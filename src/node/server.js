// ─────────────────────────────────────────────────────────────────────────────
// NODO DE ESTACIONAMIENTO
// Cada estacionamiento ejecuta su propia instancia de este proceso.
//  - Es la ÚNICA fuente de verdad (autoridad) de sus espacios y reservas.
//  - Persiste su estado localmente (data/<LOT_ID>.json), así sobrevive a reinicios.
//  - Simula sensores (no hay hardware real) que ocupan/liberan espacios.
//  - Envía heartbeats con su snapshot al gateway (modelo push).
//  - Puede simular fallos de red: online | intermittent | offline.
// ─────────────────────────────────────────────────────────────────────────────
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import {
  loadLots, paths, sendJson, readRaw, fetchJson, makeLogger, writeJsonAtomic, sleep, rand, uuidv7,
  deriveNodeKey, signedHeaders, verifySignature,
} from '../shared/util.js';

const LOT_ID = (process.env.LOT_ID || 'UC').toUpperCase();
const lot = loadLots().find((l) => l.id === LOT_ID);
if (!lot) {
  console.error(`LOT_ID desconocido: ${LOT_ID}`);
  process.exit(1);
}

const PORT = Number(process.env.PORT || lot.port);
const HOST = process.env.HOST || '0.0.0.0';
// Se admiten varios gateways separados por coma (replicación del agregador).
const GATEWAY_URLS = (process.env.GATEWAY_URLS || process.env.GATEWAY_URL || 'http://localhost:3000')
  .split(',').map((s) => s.trim()).filter(Boolean);
// En Kubernetes el gateway puede tener N réplicas (HPA). Con GATEWAY_DNS=<servicio-headless>:<puerto>[,...]
// el nodo resuelve en cada heartbeat la IP de TODAS las réplicas y les envía el snapshot a cada una.
const GATEWAY_DNS = process.env.GATEWAY_DNS || '';
const SELF_URL = process.env.SELF_URL || `http://localhost:${PORT}`;
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS || 2000);
// Heartbeat condicional: si nada cambió se envía solo {lotId, epoch, version} (≈100 B) y el
// snapshot completo (≈2 KB) solo ante cambios o, como respaldo, cada FULL_SYNC_MS.
const FULL_SYNC_MS = Number(process.env.FULL_SYNC_MS || 30_000);
const SENSOR_MIN_MS = Number(process.env.SENSOR_MIN_MS || 2500);
const SENSOR_MAX_MS = Number(process.env.SENSOR_MAX_MS || 6000);
const GRACE_MIN = Number(process.env.GRACE_MIN || 15); // tolerancia tras la hora de llegada
// Las claves de idempotencia se olvidan pasado este tiempo (acota el almacenamiento).
// Máximo de reservas activas simultáneas de un mismo usuario en este estacionamiento
// (evita que una persona o un bot acapare espacios).
const MAX_ACTIVE_PER_USER = Number(process.env.MAX_ACTIVE_PER_USER || 2);
// Espacios de contingencia: no se reservan directamente; se usan para reubicar a quien
// encuentra su espacio reservado ocupado por otro vehículo.
const CONTINGENCY_SPACES = process.env.CONTINGENCY_SPACES === undefined ? 2 : Number(process.env.CONTINGENCY_SPACES);
// Probabilidad, en cada lectura de sensores, de que un conductor sin reserva ocupe un espacio reservado.
const INTRUDER_RATE = process.env.INTRUDER_RATE === undefined ? 0.01 : Number(process.env.INTRUDER_RATE);
const IDEMPOTENCY_TTL_MS = Number(process.env.IDEMPOTENCY_TTL_MS || 24 * 3600_000);
const DATA_FILE = path.join(paths.data, `${LOT_ID}.json`);
// Clave de este nodo para firmar heartbeats y verificar las peticiones del gateway.
// En Kubernetes llega ya derivada (NODE_KEY); en desarrollo puede derivarse del maestro.
const NODE_KEY = process.env.NODE_KEY
  || (process.env.NODE_KEYS_SECRET ? deriveNodeKey(process.env.NODE_KEYS_SECRET, LOT_ID) : '');

const log = makeLogger(`nodo ${LOT_ID}`);

// Modo de red simulado. El panel de administración lo cambia en caliente.
let networkMode = ['online', 'intermittent', 'offline'].includes(process.env.INITIAL_MODE)
  ? process.env.INITIAL_MODE : 'online';

// ── Estado ───────────────────────────────────────────────────────────────────
function initialState() {
  const spaces = [];
  for (const aisle of lot.aisles) {
    for (let i = 1; i <= lot.spacesPerAisle; i++) {
      spaces.push({
        id: `${aisle}${String(i).padStart(2, '0')}`,
        aisle,
        status: Math.random() < lot.targetOccupancy ? 'ocupado' : 'libre',
        reservationCode: null,
        updatedAt: Date.now(),
      });
    }
  }
  return {
    lotId: LOT_ID,
    // epoch identifica una "vida" del estado. Si se borra el archivo, cambia,
    // y el gateway sabe que debe aceptar una versión menor.
    epoch: crypto.randomUUID(),
    version: 1,
    spaces,
    reservations: {},
    idempotency: {}, // idempotencyKey -> { code, spaceId, at }
  };
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    log(`Estado recuperado de disco (versión ${s.version}).`);
    return s;
  } catch {
    const s = initialState();
    writeJsonAtomic(DATA_FILE, s);
    log('Estado inicial creado.');
    return s;
  }
}

const state = loadState();
state.reassignments ||= [];
const spaceById = (id) => state.spaces.find((s) => s.id === id);
// Los últimos espacios del último pasillo son los de contingencia (p. ej. E07 y E08).
const contingencyIds = new Set(CONTINGENCY_SPACES > 0 ? state.spaces.slice(-CONTINGENCY_SPACES).map((s) => s.id) : []);
/** Estado visible de un espacio: un espacio de contingencia libre se muestra como "contingencia". */
const visibleStatus = (s) => (s.status === 'libre' && contingencyIds.has(s.id) ? 'contingencia' : s.status);

let saveTimer = null;
/** Toda mutación pasa por aquí: incrementa la versión (reloj lógico) y persiste. */
function commit(reason) {
  state.version += 1;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => writeJsonAtomic(DATA_FILE, state), 100);
  if (reason) log(`v${state.version} · ${reason}`);
  // Propagación inmediata de cambios importantes (no esperar al siguiente heartbeat).
  pushSnapshot();
}

function snapshot() {
  const free = state.spaces.filter((s) => visibleStatus(s) === 'libre').length;
  return {
    lotId: LOT_ID,
    epoch: state.epoch,
    version: state.version,
    generatedAt: Date.now(),
    total: state.spaces.length,
    free,
    spaces: state.spaces.map((s) => ({ id: s.id, aisle: s.aisle, status: visibleStatus(s) })),
    // Reubicaciones recientes: el gateway las avisa en tiempo real a los usuarios afectados.
    reassignments: state.reassignments.slice(-10),
  };
}

// ── Simulación de sensores ───────────────────────────────────────────────────
// Los sensores siguen funcionando aunque el nodo pierda conectividad con el gateway:
// el estado local sigue cambiando y se reconcilia al volver la conexión.
function sensorTick() {
  const candidates = state.spaces.filter((s) => s.status !== 'reservado');
  if (candidates.length) {
    const s = candidates[Math.floor(Math.random() * candidates.length)];
    const next = Math.random() < lot.targetOccupancy ? 'ocupado' : 'libre';
    if (next !== s.status) {
      s.status = next;
      s.updatedAt = Date.now();
      commit(`sensor ${s.id} → ${next}`);
    }
  }
  // Un conductor que no conoce el sistema estaciona en un espacio reservado.
  if (Math.random() < INTRUDER_RATE) {
    const reserved = state.spaces.filter((s) => s.status === 'reservado');
    if (reserved.length) handleIntruder(reserved[Math.floor(Math.random() * reserved.length)]);
  }
  setTimeout(sensorTick, rand(SENSOR_MIN_MS, SENSOR_MAX_MS));
}

// ── Conflicto entre la reserva y el mundo físico ─────────────────────────────
// El sensor detecta un vehículo en un espacio reservado sin check-in. Regla: el mundo
// físico prevalece (no se puede "deshacer" un auto estacionado). El espacio pasa a
// ocupado y la reserva se reubica: primero en un espacio de contingencia y, si no hay,
// en el libre más cercano. Si no queda ninguno, la reserva queda en "conflicto".
function nearestFree(from) {
  const free = state.spaces.filter((s) => s.status === 'libre' && s.id !== from.id);
  const contingency = free.find((s) => contingencyIds.has(s.id));
  if (contingency) return contingency;
  const ai = (s) => lot.aisles.indexOf(s.aisle);
  const num = (s) => Number(s.id.slice(s.aisle.length));
  free.sort((a, b) => (Math.abs(ai(a) - ai(from)) - Math.abs(ai(b) - ai(from))) || (Math.abs(num(a) - num(from)) - Math.abs(num(b) - num(from))));
  return free[0] || null;
}

function handleIntruder(space) {
  const now = Date.now();
  const code = space.reservationCode;
  const r = code && state.reservations[code];
  space.status = 'ocupado';
  space.reservationCode = null;
  space.updatedAt = now;
  if (!r || r.status !== 'activa') {
    commit(`sensor ${space.id} → ocupado`);
    return { spaceId: space.id };
  }
  const target = nearestFree(space);
  const from = r.spaceId;
  if (target) {
    target.status = 'reservado';
    target.reservationCode = code;
    target.updatedAt = now;
    r.spaceId = target.id;
    r.reassignedFrom = from;
    r.reassignedAt = now;
  } else {
    r.status = 'conflicto';
  }
  const notice = { code, from, to: target?.id ?? null, status: r.status, at: now };
  state.reassignments.push(notice);
  if (state.reassignments.length > 20) state.reassignments.shift();
  commit(`vehículo sin reserva en ${from}: reserva ${code} ${target ? `reubicada en ${target.id}` : 'sin espacio disponible (conflicto)'}`);
  return notice;
}

// Expiración de reservas: si pasa la hora de llegada + tolerancia, se libera.
function expireReservations() {
  const now = Date.now();
  // Limpieza de claves de idempotencia antiguas (no cambia el estado visible: no sube la versión).
  for (const [k, v] of Object.entries(state.idempotency)) {
    const at = typeof v === 'string' ? state.reservations[v]?.createdAt ?? 0 : v.at;
    if (now - at > IDEMPOTENCY_TTL_MS) delete state.idempotency[k];
  }
  for (const r of Object.values(state.reservations)) {
    if (r.status === 'activa' && now > r.arrivalTime + GRACE_MIN * 60_000) {
      r.status = 'expirada';
      const s = spaceById(r.spaceId);
      if (s && s.reservationCode === r.code) {
        s.status = 'libre';
        s.reservationCode = null;
      }
      commit(`reserva ${r.code} expirada`);
    }
  }
}

// ── Heartbeats al gateway ────────────────────────────────────────────────────
async function gatewayTargets() {
  if (!GATEWAY_DNS) return GATEWAY_URLS;
  // Admite varios servicios headless separados por coma (p. ej. gateway + Rollouts).
  const groups = await Promise.all(GATEWAY_DNS.split(',').map((s) => s.trim()).filter(Boolean).map(async (entry) => {
    const [host, port = '3000'] = entry.split(':');
    try {
      const addrs = await dns.lookup(host, { all: true, family: 4 });
      return addrs.map((a) => `http://${a.address}:${port}`);
    } catch {
      return []; // servicio sin réplicas todavía
    }
  }));
  const targets = [...new Set(groups.flat())];
  return targets.length ? targets : GATEWAY_URLS;
}

let pushing = false;
let pushAgain = false;
let lastFull = { epoch: null, version: -1, at: 0 };
const hbStats = { full: 0, light: 0, bytesFull: 0, bytesLight: 0 };

async function sendTo(target, body) {
  const headers = NODE_KEY ? signedHeaders(NODE_KEY, LOT_ID, 'POST', '/internal/sync', body) : {};
  const size = JSON.stringify(body).length;
  if (body.snapshot) { hbStats.full += 1; hbStats.bytesFull += size; } else { hbStats.light += 1; hbStats.bytesLight += size; }
  return fetchJson(`${target}/internal/sync`, { method: 'POST', body, headers, timeoutMs: 2000 }).catch(() => null);
}
async function pushSnapshot() {
  if (pushing) { pushAgain = true; return; }
  pushing = true;
  try {
    do {
      pushAgain = false;
      if (networkMode === 'offline') return;
      if (networkMode === 'intermittent') {
        if (Math.random() < 0.6) return; // paquete perdido
        await sleep(rand(300, 2500));    // latencia alta
      }
      const targets = await gatewayTargets();
      const now = Date.now();
      const needFull = state.epoch !== lastFull.epoch || state.version !== lastFull.version || now - lastFull.at > FULL_SYNC_MS;
      if (needFull) {
        const snap = snapshot();
        await Promise.all(targets.map((g) => sendTo(g, { url: SELF_URL, snapshot: snap })));
        lastFull = { epoch: snap.epoch, version: snap.version, at: now };
      } else {
        const light = { url: SELF_URL, heartbeat: { lotId: LOT_ID, epoch: state.epoch, version: state.version } };
        await Promise.all(targets.map(async (g) => {
          const r = await sendTo(g, light);
          // Una réplica nueva (o que perdió un snapshot) pide el estado completo.
          if (r?.data?.needSnapshot) await sendTo(g, { url: SELF_URL, snapshot: snapshot() });
        }));
      }
    } while (pushAgain);
  } finally {
    pushing = false;
  }
}

// ── Lógica de reservas ───────────────────────────────────────────────────────
/** Localizador legible y único dentro del nodo (se comprueba que no exista ya). */
function makeCode(spaceId, arrival) {
  const d = new Date(arrival);
  const ddmm = `${String(d.getDate()).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}`;
  for (let len = 3; ; len++) {
    for (let i = 0; i < 20; i++) {
      const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, len);
      const code = `PS-${ddmm}-${spaceId}-${suffix}`;
      if (!state.reservations[code]) return code;
    }
  }
}

/**
 * Crear reserva. Node.js ejecuta este bloque sin interrupciones (un solo hilo,
 * sin await entre la validación y la escritura), por lo que la comprobación
 * "¿está libre?" y la asignación son ATÓMICAS: dos peticiones simultáneas por el
 * mismo espacio nunca pueden ganar ambas.
 */
function createReservation({ spaceId, arrivalTime, userId, idempotencyKey }) {
  // Idempotencia: un reintento de la misma operación devuelve el mismo resultado.
  const prior = idempotencyKey && state.idempotency[idempotencyKey];
  if (prior) {
    const code = typeof prior === 'string' ? prior : prior.code;
    const r = state.reservations[code];
    // La misma clave con OTRA solicitud es un error del cliente, no un reintento.
    if (r && r.spaceId !== spaceId) {
      return { status: 422, body: { error: 'IDEMPOTENCY_MISMATCH', message: 'La clave de idempotencia ya se usó para otra solicitud.' } };
    }
    if (r) return { status: 200, body: { ...r, replayed: true } };
  }
  const s = spaceById(spaceId);
  if (!s) return { status: 404, body: { error: 'SPACE_NOT_FOUND', message: `El espacio ${spaceId} no existe.` } };
  if (contingencyIds.has(spaceId)) {
    return { status: 409, body: { error: 'CONTINGENCY', message: `El espacio ${spaceId} está reservado para reubicar a conductores cuyo espacio fue ocupado.`, currentStatus: 'contingencia' } };
  }

  const arrival = Number(arrivalTime) || Date.now();
  const now = Date.now();
  if (arrival < now - 10 * 60_000 || arrival > now + 24 * 3600_000) {
    return { status: 400, body: { error: 'INVALID_TIME', message: 'La hora de llegada debe estar dentro de las próximas 24 horas.' } };
  }
  if (s.status !== 'libre') {
    return {
      status: 409,
      body: { error: 'SPACE_TAKEN', message: `El espacio ${spaceId} ya no está disponible (${s.status}).`, currentStatus: s.status, version: state.version },
    };
  }
  if (userId && userId !== 'anon') {
    const active = Object.values(state.reservations).filter((r) => r.userId === userId && r.status === 'activa').length;
    if (active >= MAX_ACTIVE_PER_USER) {
      return {
        status: 409,
        body: { error: 'USER_LIMIT', message: `Ya tienes ${active} reservas activas en este estacionamiento (máximo ${MAX_ACTIVE_PER_USER}). Cancela una para reservar otra.` },
      };
    }
  }
  const code = makeCode(spaceId, arrival);
  const reservation = {
    id: `res_${uuidv7()}`, // identificador interno, único y no reutilizable
    code, lotId: LOT_ID, spaceId, userId: userId || 'anon', arrivalTime: arrival,
    createdAt: now, status: 'activa',
  };
  state.reservations[code] = reservation;
  if (idempotencyKey) state.idempotency[idempotencyKey] = { code, spaceId, at: now };
  s.status = 'reservado';
  s.reservationCode = code;
  s.updatedAt = now;
  commit(`reserva ${code} creada (${spaceId})`);
  return { status: 201, body: reservation };
}

/** Check-in: el conductor llegó y ocupa su espacio. Idempotente. */
function checkIn(code) {
  const r = state.reservations[code];
  if (!r) return { status: 404, body: { error: 'NOT_FOUND', message: 'Reserva no encontrada.' } };
  if (r.status === 'completada') return { status: 200, body: { ...r, alreadyCheckedIn: true } };
  if (r.status !== 'activa') return { status: 409, body: { error: 'NOT_ACTIVE', message: `La reserva está ${r.status}.` } };
  const s = spaceById(r.spaceId);
  if (s && s.reservationCode === code) {
    s.status = 'ocupado';
    s.reservationCode = null;
    s.updatedAt = Date.now();
  }
  r.status = 'completada';
  r.checkedInAt = Date.now();
  commit(`check-in de ${code} en ${r.spaceId}`);
  return { status: 200, body: r };
}

function cancelReservation(code) {
  const r = state.reservations[code];
  if (!r) return { status: 404, body: { error: 'NOT_FOUND', message: 'Reserva no encontrada.' } };
  // Idempotente: cancelar dos veces (p. ej. un reintento tras perder la respuesta) no es un error.
  if (r.status === 'cancelada') return { status: 200, body: { ...r, alreadyCancelled: true } };
  if (r.status !== 'activa') return { status: 409, body: { error: 'NOT_ACTIVE', message: `La reserva está ${r.status}.` } };
  r.status = 'cancelada';
  const s = spaceById(r.spaceId);
  if (s && s.reservationCode === code) {
    s.status = 'libre';
    s.reservationCode = null;
    s.updatedAt = Date.now();
  }
  commit(`reserva ${code} cancelada`);
  return { status: 200, body: r };
}

// ── Servidor HTTP ────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/health') {
      return sendJson(res, 200, { lotId: LOT_ID, version: state.version, mode: networkMode });
    }
    // Zero Trust: estar dentro de la red no basta. Toda petición (salvo /health, usada por
    // las sondas) debe venir firmada por el gateway con la clave de este nodo.
    const raw = await readRaw(req);
    if (NODE_KEY) {
      const why = verifySignature(NODE_KEY, req, p, raw);
      if (why) {
        log(`Petición rechazada ${req.method} ${p}: ${why}`);
        return sendJson(res, 401, { error: 'UNAUTHORIZED', message: why });
      }
    }
    const readBody = async () => (raw ? JSON.parse(raw) : {});

    // Canal de administración "fuera de banda": no se ve afectado por el fallo
    // simulado (equivale a la consola del operador en sitio).
    if (p.startsWith('/admin/')) {
      if (req.method === 'GET' && p === '/admin/state') {
        return sendJson(res, 200, { lotId: LOT_ID, mode: networkMode, version: state.version, free: snapshot().free, total: state.spaces.length, heartbeats: hbStats });
      }
      if (req.method === 'POST' && p === '/admin/network') {
        const { mode } = await readBody(req);
        if (!['online', 'intermittent', 'offline'].includes(mode)) return sendJson(res, 400, { error: 'Modo inválido' });
        const prev = networkMode;
        networkMode = mode;
        log(`Modo de red: ${prev} → ${mode}`);
        if (mode !== 'offline') pushSnapshot(); // reconciliación inmediata al reconectar
        return sendJson(res, 200, { lotId: LOT_ID, mode });
      }
      // Respaldo: estado completo del nodo (lo pide el CronJob de respaldos).
      if (req.method === 'GET' && p === '/admin/backup') {
        return sendJson(res, 200, { ...state, backupAt: Date.now() });
      }
      // Restauración desde un respaldo (p. ej. tras perder el volumen). Se crea una NUEVA
      // encarnación (epoch) para que los gateways acepten el estado aunque su versión sea menor.
      if (req.method === 'POST' && p === '/admin/restore') {
        const { state: saved } = await readBody(req);
        if (saved?.lotId !== LOT_ID || !Array.isArray(saved.spaces)) {
          return sendJson(res, 400, { error: 'INVALID_BACKUP', message: `El respaldo no es de ${LOT_ID}.` });
        }
        const { backupAt, ...rest } = saved;
        Object.keys(state).forEach((k) => delete state[k]);
        Object.assign(state, rest, { epoch: crypto.randomUUID() });
        state.reassignments ||= [];
        state.idempotency ||= {};
        commit(`estado restaurado desde un respaldo del ${new Date(backupAt || Date.now()).toISOString()}`);
        writeJsonAtomic(DATA_FILE, state);
        return sendJson(res, 200, { lotId: LOT_ID, version: state.version, epoch: state.epoch });
      }
      // Simulación: un vehículo sin reserva ocupa un espacio reservado.
      if (req.method === 'POST' && p === '/admin/intruder') {
        const { spaceId } = await readBody(req);
        const candidates = state.spaces.filter((s) => s.status === 'reservado' && (!spaceId || s.id === spaceId));
        if (!candidates.length) return sendJson(res, 409, { error: 'NO_RESERVED_SPACE', message: 'No hay espacios reservados para la simulación.' });
        return sendJson(res, 200, handleIntruder(candidates[Math.floor(Math.random() * candidates.length)]));
      }
      return sendJson(res, 404, { error: 'Not found' });
    }

    // ── Simulación de fallos de red para el tráfico normal ──
    if (networkMode === 'offline') {
      // No respondemos: el cliente experimentará un timeout, como en una caída real.
      setTimeout(() => req.socket.destroy(), 30_000);
      return;
    }
    if (networkMode === 'intermittent') {
      if (Math.random() < 0.3) return req.socket.destroy(); // conexión cortada
      await sleep(rand(200, 1500));
    }

    if (req.method === 'GET' && p === '/snapshot') {
      return sendJson(res, 200, snapshot());
    }
    if (req.method === 'POST' && p === '/reservations') {
      const body = await readBody(req);
      const result = createReservation(body);
      // En modo intermitente, a veces la respuesta se pierde DESPUÉS de procesar:
      // el gateway reintentará y la idempotencia evitará una reserva duplicada.
      if (networkMode === 'intermittent' && result.status === 201 && Math.random() < 0.3) {
        log(`(simulación) respuesta de ${result.body.code} perdida en la red`);
        return req.socket.destroy();
      }
      return sendJson(res, result.status, result.body);
    }
    const ci = p.match(/^\/reservations\/([\w-]+)\/checkin$/);
    if (ci && req.method === 'POST') {
      const result = checkIn(ci[1]);
      return sendJson(res, result.status, result.body);
    }
    let m = p.match(/^\/reservations\/([\w-]+)$/);
    if (m && req.method === 'GET') {
      const r = state.reservations[m[1]];
      return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: 'NOT_FOUND' });
    }
    if (m && req.method === 'DELETE') {
      const result = cancelReservation(m[1]);
      return sendJson(res, result.status, result.body);
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    log('Error:', err.message);
    return sendJson(res, 500, { error: 'INTERNAL', message: err.message });
  }
});

server.listen(PORT, HOST, () => {
  log(`${lot.name} escuchando en ${SELF_URL} · gateway(s): ${GATEWAY_URLS.join(', ')} · modo ${networkMode}`);
  if (!NODE_KEY) log('AVISO: sin NODE_KEY, la autenticación con el gateway está desactivada (solo para desarrollo).');
  setInterval(pushSnapshot, HEARTBEAT_MS);
  setInterval(expireReservations, 10_000);
  setTimeout(sensorTick, rand(SENSOR_MIN_MS, SENSOR_MAX_MS));
  pushSnapshot();
});

function shutdown() {
  writeJsonAtomic(DATA_FILE, state);
  log('Estado guardado. Apagando.');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
