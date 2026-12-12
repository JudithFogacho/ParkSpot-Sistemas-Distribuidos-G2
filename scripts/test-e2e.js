// Prueba de extremo a extremo: levanta gateway + 3 nodos en puertos alternos
// y verifica consistencia, idempotencia, concurrencia y tolerancia a fallos.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { loadLots, fetchJson, sleep, signedHeaders, deriveNodeKey } from '../src/shared/util.js';

const GW = 3900;
const SECRET = crypto.randomBytes(16).toString('hex');
const ADMIN = 'token-de-prueba';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkspot-test-'));
const lots = loadLots();
const procs = [];
const nodePort = (i) => 4900 + i;

const start = (script, env) => procs.push(spawn(process.execPath, [script], { env: { ...process.env, DATA_DIR: dataDir, NODE_KEYS_SECRET: SECRET, ...env }, stdio: 'ignore' }));
start('src/gateway/server.js', {
  PORT: String(GW), ONLINE_MS: '3000', STALE_MS: '6000',
  FORWARD_TIMEOUT_MS: '800', SSE_MAX_PER_IP: '3', ADMIN_TOKEN: ADMIN, BREAKER_FAILS: '3', BREAKER_OPEN_MS: '2000',
  NODE_URLS: lots.map((l, i) => `${l.id}=http://localhost:${nodePort(i)}`).join(','),
});
lots.forEach((l, i) => start('src/node/server.js', {
  LOT_ID: l.id, PORT: String(nodePort(i)), GATEWAY_URL: `http://localhost:${GW}`, HEARTBEAT_MS: '1000', INTRUDER_RATE: '0',
}));

const api = (p, o = {}) => fetchJson(`http://localhost:${GW}${p}`, { timeoutMs: 15000, ...o, headers: { Authorization: `Bearer ${ADMIN}`, ...o.headers } });
const reserve = (lot, spaceId, key = crypto.randomUUID(), userId = `test-${crypto.randomUUID().slice(0, 8)}`) =>
  api(`/api/lots/${lot}/reservations`, { method: 'POST', body: { spaceId, arrivalTime: Date.now() + 1800_000, userId, idempotencyKey: key } });
const freeSpace = async (lot) => (await api(`/api/lots/${lot}`)).data.spaces.find((s) => s.status === 'libre').id;

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log(`  ✔ ${name}`);
}

try {
  await sleep(2500);
  await step('los 3 nodos se registran y aparecen en línea', async () => {
    const { data } = await api('/api/lots');
    assert.equal(data.length, 3);
    data.forEach((l) => assert.equal(l.status, 'online', `${l.id} debería estar en línea`));
  });

  let code;
  const key = crypto.randomUUID();
  const sp = await freeSpace('UC');
  await step('reservar un espacio libre devuelve 201', async () => {
    const r = await reserve('UC', sp, key);
    assert.equal(r.status, 201);
    code = r.data.code;
  });
  await step('reintento con la misma clave de idempotencia no duplica (200, misma reserva)', async () => {
    const r = await reserve('UC', sp, key);
    assert.equal(r.status, 200);
    assert.equal(r.data.code, code);
    assert.equal(r.data.replayed, true);
  });
  await step('otro usuario no puede reservar el mismo espacio (409)', async () => {
    const r = await reserve('UC', sp);
    assert.equal(r.status, 409);
  });
  await step('20 solicitudes concurrentes por un mismo espacio → exactamente 1 gana', async () => {
    const s = await freeSpace('CC');
    const rs = await Promise.all(Array.from({ length: 20 }, () => reserve('CC', s)));
    assert.equal(rs.filter((r) => r.status === 201).length, 1);
    assert.equal(rs.filter((r) => r.status === 409).length, 19);
  });
  await step('la reserva tiene un identificador res_<UUIDv7> además del localizador', async () => {
    const r = await api(`/api/lots/UC/reservations/${code}`);
    assert.match(r.data.id, /^res_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  await step('reutilizar la clave de idempotencia para OTRO espacio → 422', async () => {
    const other = await freeSpace('UC');
    const r = await reserve('UC', other, key);
    assert.equal(r.status, 422);
    assert.equal(r.data.error, 'IDEMPOTENCY_MISMATCH');
  });
  await step('cancelar libera el espacio', async () => {
    const r = await api(`/api/lots/UC/reservations/${code}`, { method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'cancelada');
    const again = await reserve('UC', sp);
    assert.equal(again.status, 201);
  });
  await step('cancelar dos veces es idempotente (200 + alreadyCancelled)', async () => {
    const r = await api(`/api/lots/UC/reservations/${code}`, { method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.equal(r.data.alreadyCancelled, true);
  });
  await step('nodo sin conexión → el gateway lo marca offline y rechaza reservas (503, fail-fast)', async () => {
    await api('/api/admin/nodes/HM/network', { method: 'POST', body: { mode: 'offline' } });
    await sleep(7500);
    const { data } = await api('/api/lots');
    const hm = data.find((l) => l.id === 'HM');
    assert.equal(hm.status, 'offline');
    assert.equal(hm.free, null);
    const r = await reserve('HM', 'A01');
    assert.equal(r.status, 503);
    // Los demás nodos siguen funcionando (fallo parcial)
    assert.equal(data.find((l) => l.id === 'UC').status, 'online');
  });
  await step('al reconectarse, el nodo se reconcilia y vuelve a estar en línea', async () => {
    const before = (await api('/api/admin/nodes')).data.nodes.find((n) => n.id === 'HM').version;
    await api('/api/admin/nodes/HM/network', { method: 'POST', body: { mode: 'online' } });
    await sleep(2000);
    const hm = (await api('/api/lots')).data.find((l) => l.id === 'HM');
    assert.equal(hm.status, 'online');
    assert.ok(hm.version >= before);
  });
  await step('circuit breaker: tras 3 fallos seguidos se abre y rechaza al instante (503 + Retry-After)', async () => {
    await api('/api/admin/nodes/CC/network', { method: 'POST', body: { mode: 'offline' } });
    const s = await freeSpace('CC');
    const first = await reserve('CC', s); // 3 intentos con timeout → resultado incierto
    assert.equal(first.status, 504);
    const t0 = Date.now();
    const second = await reserve('CC', s);
    assert.equal(second.status, 503);
    assert.equal(second.data.error, 'CIRCUIT_OPEN');
    assert.ok(Date.now() - t0 < 500, 'con el circuito abierto no se espera ningún timeout');
    const n = (await api('/api/admin/nodes')).data.nodes.find((x) => x.id === 'CC');
    assert.equal(n.breaker.state, 'open');
  });
  await step('circuit breaker: semiabierto → una petición de prueba exitosa lo vuelve a cerrar', async () => {
    await api('/api/admin/nodes/CC/network', { method: 'POST', body: { mode: 'online' } });
    await sleep(2200);
    const r = await reserve('CC', await freeSpace('CC'));
    assert.equal(r.status, 201);
    const n = (await api('/api/admin/nodes')).data.nodes.find((x) => x.id === 'CC');
    assert.equal(n.breaker.state, 'closed');
  });
  await step('en modo intermitente, reintentos + idempotencia → nunca reservas duplicadas', async () => {
    await api('/api/admin/nodes/UC/network', { method: 'POST', body: { mode: 'intermittent' } });
    const outcomes = [];
    for (let i = 0; i < 5; i++) {
      const s = await freeSpace('UC').catch(() => null);
      if (!s) continue;
      const k = crypto.randomUUID();
      let r = await reserve('UC', s, k);
      while (r.status === 504) r = await reserve('UC', s, k); // el cliente reintenta con la misma clave
      outcomes.push(r.status);
    }
    await api('/api/admin/nodes/UC/network', { method: 'POST', body: { mode: 'online' } });
    await sleep(1500);
    const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'UC.json'), 'utf8'));
    const active = Object.values(st.reservations).filter((r) => r.status === 'activa');
    const perSpace = new Set(active.map((r) => r.spaceId));
    assert.equal(perSpace.size, active.length, 'no puede haber 2 reservas activas en un mismo espacio');
    assert.ok(outcomes.every((s) => [200, 201, 409, 503].includes(s)), `resultados: ${outcomes}`);
  });
  await step('los espacios de contingencia se ven como tales y no se pueden reservar (409 CONTINGENCY)', async () => {
    await sleep(2500); // tras el modo intermitente, el circuit breaker de UC puede seguir abierto
    const spaces = (await api('/api/lots/UC')).data.spaces;
    const cont = spaces.filter((s) => s.status === 'contingencia').map((s) => s.id);
    assert.deepEqual(cont.filter((id) => ['E07', 'E08'].includes(id)), cont, `contingencia: ${cont}`);
    if (cont.length) {
      const r = await reserve('UC', cont[0]);
      assert.equal(r.status, 409);
      assert.equal(r.data.error, 'CONTINGENCY');
    }
  });
  let moved;
  await step('vehículo sin reserva en un espacio reservado → el espacio queda ocupado y la reserva se reubica', async () => {
    const s = await freeSpace('UC');
    const r = await reserve('UC', s);
    assert.equal(r.status, 201);
    const n = await api('/api/admin/nodes/UC/intruder', { method: 'POST', body: { spaceId: s } });
    assert.equal(n.status, 200);
    assert.equal(n.data.from, s);
    assert.ok(n.data.to && n.data.to !== s, 'debe reubicarse en otro espacio');
    const after = await api(`/api/lots/UC/reservations/${r.data.code}`);
    assert.equal(after.data.spaceId, n.data.to);
    assert.equal(after.data.reassignedFrom, s);
    const spaces = (await api('/api/lots/UC')).data.spaces;
    assert.equal(spaces.find((x) => x.id === s).status, 'ocupado');
    assert.equal(spaces.find((x) => x.id === n.data.to).status, 'reservado');
    moved = after.data;
  });
  await step('check-in: la reserva pasa a completada y el espacio a ocupado (idempotente)', async () => {
    const r = await api(`/api/lots/UC/reservations/${moved.code}/checkin`, { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'completada');
    const again = await api(`/api/lots/UC/reservations/${moved.code}/checkin`, { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(again.data.alreadyCheckedIn, true);
  });
  await step('heartbeat condicional: sin cambios se envían heartbeats ligeros', async () => {
    const hb = (await api('/api/admin/nodes')).data.nodes.find((x) => x.id === 'UC').heartbeats;
    assert.ok(hb.full > 0 && hb.light > 0, JSON.stringify(hb));
    assert.ok(hb.bytesLight / hb.light < hb.bytesFull / hb.full / 5, 'el heartbeat ligero debe ser mucho más pequeño');
  });
  await step('heartbeat condicional: si la réplica no tiene esa versión, pide el snapshot completo', async () => {
    const body = { heartbeat: { lotId: 'UC', epoch: 'otra-encarnacion', version: 1 } };
    const headers = signedHeaders(deriveNodeKey(SECRET, 'UC'), 'UC', 'POST', '/internal/sync', body);
    const r = await api('/internal/sync', { method: 'POST', body, headers });
    assert.equal(r.status, 200);
    assert.equal(r.data.needSnapshot, true);
  });
  await step('seguridad: un heartbeat sin firma se rechaza (401) y no cambia la dirección del nodo', async () => {
    const snap = (await api('/api/lots/UC')).data;
    const r = await api('/internal/sync', { method: 'POST', body: { url: 'http://atacante:9999', snapshot: { lotId: 'UC', epoch: 'x', version: 1e9, spaces: [], free: 99, total: 99 } } });
    assert.equal(r.status, 401);
    const n = (await api('/api/admin/nodes')).data.nodes.find((x) => x.id === 'UC');
    assert.notEqual(n.url, 'http://atacante:9999');
    assert.equal((await api('/api/lots/UC')).data.total, snap.total);
  });
  await step('seguridad: un nodo no puede publicar datos de otro estacionamiento (403)', async () => {
    const body = { snapshot: { lotId: 'CC', epoch: 'x', version: 1e9, spaces: [], free: 0, total: 0 } };
    const headers = signedHeaders(deriveNodeKey(SECRET, 'UC'), 'UC', 'POST', '/internal/sync', body);
    const r = await api('/internal/sync', { method: 'POST', body, headers });
    assert.equal(r.status, 403);
  });
  await step('seguridad: reservar directamente en el nodo sin la firma del gateway → 401', async () => {
    const r = await fetchJson(`http://localhost:${nodePort(0)}/reservations`, { method: 'POST', body: { spaceId: 'A01', userId: 'intruso' } });
    assert.equal(r.status, 401);
  });
  await step('seguridad: el panel de administración exige el token (401 sin él)', async () => {
    const r = await fetchJson(`http://localhost:${GW}/api/admin/nodes`);
    assert.equal(r.status, 401);
  });
  await step('respaldo y restauración: se vuelve al estado respaldado con una nueva encarnación', async () => {
    const backupDir = path.join(dataDir, 'backups');
    const env = { ...process.env, NODE_KEYS_SECRET: SECRET, BACKUP_DIR: backupDir, NODE_URLS: lots.map((l, i) => `${l.id}=http://localhost:${nodePort(i)}`).join(',') };
    const run = (...args) => new Promise((resolve) => spawn(process.execPath, ['src/backup/run.js', ...args], { env, stdio: 'ignore' }).on('exit', resolve));
    assert.equal(await run(), 0);
    const files = fs.readdirSync(path.join(backupDir, 'CC'));
    assert.equal(files.length, 1);
    const r = await reserve('CC', await freeSpace('CC'));
    assert.equal(r.status, 201);
    assert.equal(await run('restore', 'CC', path.join(backupDir, 'CC', files[0])), 0);
    await sleep(1500);
    assert.equal((await api(`/api/lots/CC/reservations/${r.data.code}`)).status, 404, 'la reserva posterior al respaldo no existe');
    // El gateway acepta el estado restaurado (versión menor) porque llega con una nueva encarnación.
    assert.equal((await api('/api/lots/CC')).data.status, 'online');
  });
  await step('coordinación: sin Kubernetes la única réplica es la líder y calcula los SLO', async () => {
    const c = (await api('/api/cluster')).data;
    assert.equal(c.mode, 'local');
    assert.equal(c.isLeader, true);
    const r = (await api('/api/slo')).data;
    const reads = r.indicators.find((i) => i.kind === 'read');
    const reserves = r.indicators.find((i) => i.kind === 'reserve');
    assert.ok(reads.requests > 10 && reserves.requests > 10, JSON.stringify(r.indicators.map((i) => i.requests)));
    assert.ok(reads.availability > 0 && reads.p95 > 0);
  });
  await step('las métricas internas exigen la firma de otra réplica (401 sin ella)', async () => {
    const r = await fetchJson(`http://localhost:${GW}/internal/metrics`);
    assert.equal(r.status, 401);
  });
  await step('un mismo usuario no puede tener más de 2 reservas activas por estacionamiento (409 USER_LIMIT)', async () => {
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await reserve('HM', await freeSpace('HM'), undefined, 'acaparador'));
    assert.deepEqual(results.map((r) => r.status), [201, 201, 409]);
    assert.equal(results[2].data.error, 'USER_LIMIT');
  });
  await step('SSE: se limita el número de conexiones en tiempo real por cliente (429)', async () => {
    const open = [];
    const connect = () => new Promise((resolve) => {
      const rq = http.get(`http://localhost:${GW}/api/events`, (res) => { open.push(rq); resolve(res.statusCode); });
      rq.on('error', () => resolve(0));
    });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push(await connect());
    open.forEach((rq) => rq.destroy());
    assert.deepEqual(codes, [200, 200, 200, 429]);
  });
  await step('limitación de tasa: una ráfaga por encima del cubo recibe 429 con Retry-After', async () => {
    const rs = await Promise.all(Array.from({ length: 80 }, () => api('/api/lots')));
    const limited = rs.filter((r) => r.status === 429);
    assert.ok(limited.length >= 30, `429 recibidos: ${limited.length}`);
    assert.ok(limited[0].data.retryAfterS >= 1);
  });
  console.log(`\n${passed} pruebas superadas.`);
} catch (err) {
  console.error('\n✖ Falló:', err.message);
  process.exitCode = 1;
} finally {
  procs.forEach((p) => p.kill('SIGTERM'));
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
