// ─────────────────────────────────────────────────────────────────────────────
// GATEWAY / AGREGADOR
//  - Recibe heartbeats (snapshots) de cada nodo y mantiene una caché integrada.
//  - Calcula el estado de conexión de cada nodo según la antigüedad del último dato:
//      online (< ONLINE_MS) · intermittent (< STALE_MS) · offline (sin datos recientes)
//  - LECTURAS: se sirven desde la caché (disponibilidad alta), indicando su frescura.
//  - ESCRITURAS (reservas): se reenvían SIEMPRE al nodo dueño, que decide (consistencia).
//    Con timeout, reintentos con backoff exponencial + jitter, clave de idempotencia
//    y un circuit breaker por nodo (cerrado → abierto → semiabierto).
//  - Envía actualizaciones en tiempo real al navegador mediante Server-Sent Events.
//  - Sirve el frontend estático (public/).
// ─────────────────────────────────────────────────────────────────────────────
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { startLeaderElection } from './leader.js';
import * as metrics from './metrics.js';
import {
  loadLots, paths, sendJson, readRaw, fetchJson, makeLogger, sleep,
  deriveNodeKey, signedHeaders, verifySignature, safeEqual,
} from '../shared/util.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ONLINE_MS = Number(process.env.ONLINE_MS || 6000);
const STALE_MS = Number(process.env.STALE_MS || 15000);
const FORWARD_TIMEOUT_MS = Number(process.env.FORWARD_TIMEOUT_MS || 2500);
const MAX_RETRIES = Number(process.env.MAX_RETRIES || 3);
const BACKOFF_BASE_MS = Number(process.env.BACKOFF_BASE_MS || 250);
const BACKOFF_CAP_MS = Number(process.env.BACKOFF_CAP_MS || 2000);
// Circuit breaker: se abre tras BREAKER_FAILS fallos seguidos y prueba de nuevo tras BREAKER_OPEN_MS.
const BREAKER_FAILS = Number(process.env.BREAKER_FAILS || 5);
const BREAKER_OPEN_MS = Number(process.env.BREAKER_OPEN_MS || 10000);
// Control de carga: token bucket por cliente y límites de conexiones SSE.
const RATE_LIMIT_RPS = Number(process.env.RATE_LIMIT_RPS || 20);
const RATE_LIMIT_BURST = Number(process.env.RATE_LIMIT_BURST || 40);
const SSE_MAX_PER_IP = Number(process.env.SSE_MAX_PER_IP || 10);
const SSE_MAX_TOTAL = Number(process.env.SSE_MAX_TOTAL || 2000);
const SSE_MAX_BUFFER = Number(process.env.SSE_MAX_BUFFER || 256 * 1024); // bytes pendientes por cliente
const GATEWAY_ID = process.env.GATEWAY_ID || 'gw-1';
// Versión de la imagen (se fija al construirla: --build-arg APP_VERSION=2.0.0).
const APP_VERSION = process.env.APP_VERSION || '1.0.0';
// Simulación de un defecto en una versión nueva: fracción de peticiones /api/* que fallan con 500.
const FAULT_RATE = Math.min(1, Math.max(0, Number(process.env.FAULT_RATE || 0)));

// Seguridad: secreto maestro del que se derivan las claves de cada nodo, y token de administración.
const NODE_KEYS_SECRET = process.env.NODE_KEYS_SECRET || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// Dirección propia (para que las demás réplicas lleguen a la líder) y Service headless de las réplicas.
const SELF_URL = `http://${process.env.POD_IP || 'localhost'}:${PORT}`;
const GATEWAY_PEERS_DNS = process.env.GATEWAY_PEERS_DNS || '';
const SLO_INTERVAL_MS = Number(process.env.SLO_INTERVAL_MS || 15_000);

const log = makeLogger(`gateway ${GATEWAY_ID}`);
const lots = loadLots();
const nodeKeys = Object.fromEntries(lots.map((l) => [l.id, NODE_KEYS_SECRET ? deriveNodeKey(NODE_KEYS_SECRET, l.id) : '']));

// URL de cada nodo. Por defecto localhost:<port>; en Docker se pasa NODE_URLS=UC=http://node-uc:4001,...
const nodeUrls = Object.fromEntries(lots.map((l) => [l.id, `http://localhost:${l.port}`]));
// Las direcciones configuradas explícitamente quedan "fijadas": un heartbeat no puede cambiarlas
// (evita el envenenamiento del descubrimiento: desviar reservas a un servidor falso).
const pinnedUrls = new Set();
for (const pair of (process.env.NODE_URLS || '').split(',').filter(Boolean)) {
  const [id, url] = pair.split('=');
  nodeUrls[id.trim().toUpperCase()] = url.trim();
  pinnedUrls.add(id.trim().toUpperCase());
}

/** Petición al nodo dueño, firmada con su clave para que el nodo pueda verificar que viene del gateway. */
function nodeFetch(lotId, pathName, { method = 'GET', body, timeoutMs } = {}) {
  const headers = nodeKeys[lotId] ? signedHeaders(nodeKeys[lotId], 'gateway', method, pathName, body) : {};
  return fetchJson(`${cache[lotId].url}${pathName}`, { method, body, headers, timeoutMs });
}

// Caché: lotId -> { snapshot, lastSeen, url }
const cache = Object.fromEntries(lots.map((l) => [l.id, { snapshot: null, lastSeen: 0, url: nodeUrls[l.id] }]));
const lastStatus = {};
const seenReassignments = new Set(); // reubicaciones ya avisadas (código@hora)

// ── Control de carga ─────────────────────────────────────────────────────────
// Token bucket por IP: cada cliente tiene un cubo de RATE_LIMIT_BURST fichas que se
// rellena a RATE_LIMIT_RPS fichas/s; cada petición gasta una. Sin fichas → 429.
const buckets = new Map();
// Detrás de un Ingress o balanceador de confianza (TRUST_PROXY=1) la IP real viene en X-Forwarded-For.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const clientIp = (req) => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())
  || req.socket.remoteAddress || 'desconocido';
function takeToken(ip) {
  const now = Date.now();
  const b = buckets.get(ip) || { tokens: RATE_LIMIT_BURST, at: now };
  b.tokens = Math.min(RATE_LIMIT_BURST, b.tokens + ((now - b.at) / 1000) * RATE_LIMIT_RPS);
  b.at = now;
  buckets.set(ip, b);
  if (b.tokens < 1) return Math.ceil((1 - b.tokens) / RATE_LIMIT_RPS); // segundos hasta la próxima ficha
  b.tokens -= 1;
  return 0;
}
// Se olvidan los cubos inactivos para no acumular memoria.
setInterval(() => {
  const limit = Date.now() - 60_000;
  for (const [ip, b] of buckets) if (b.at < limit) buckets.delete(ip);
}, 30_000).unref();

function sendTooMany(res, retryAfterS, message) {
  res.setHeader('Retry-After', String(Math.max(1, retryAfterS)));
  return sendJson(res, 429, { error: 'TOO_MANY_REQUESTS', retryAfterS: Math.max(1, retryAfterS), message });
}

// ── Registro de eventos y SSE ────────────────────────────────────────────────
const events = [];
const sseClients = new Set();
const sseByIp = new Map();
function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of sseClients) {
    // Contrapresión: si un cliente no consume sus eventos (red lenta o pestaña congelada),
    // su búfer crece. Pasado SSE_MAX_BUFFER se le desconecta; al reconectarse recibe el
    // estado completo, así que no pierde consistencia.
    if (c.writableLength > SSE_MAX_BUFFER) {
      log(`Cliente SSE lento desconectado (${c.writableLength} bytes pendientes)`);
      c.destroy();
      continue;
    }
    c.write(msg);
  }
}
function logEvent(level, lotId, message) {
  const e = { id: crypto.randomUUID(), ts: Date.now(), level, lotId, message };
  events.push(e);
  if (events.length > 200) events.shift();
  log(`${lotId ? `[${lotId}] ` : ''}${message}`);
  broadcast('log', e);
}

// ── Estado de cada estacionamiento ───────────────────────────────────────────
function statusOf(lotId) {
  const c = cache[lotId];
  if (!c.snapshot) return 'offline';
  const age = Date.now() - c.lastSeen;
  if (age < ONLINE_MS) return 'online';
  if (age < STALE_MS) return 'intermittent';
  return 'offline';
}

function lotSummary(l) {
  const c = cache[l.id];
  const status = statusOf(l.id);
  return {
    id: l.id,
    name: l.name,
    access: l.access,
    distanceM: l.distanceM,
    color: l.color,
    status,
    free: status === 'offline' || !c.snapshot ? null : c.snapshot.free,
    lastKnownFree: c.snapshot ? c.snapshot.free : null,
    total: c.snapshot ? c.snapshot.total : l.aisles.length * l.spacesPerAisle,
    version: c.snapshot?.version ?? null,
    dataAgeMs: c.snapshot ? Date.now() - c.lastSeen : null,
    reservable: status !== 'offline',
  };
}

function allSummaries() {
  const list = lots.map(lotSummary);
  // Recomendado: en línea, con espacios libres; puntuación = libres / distancia.
  const candidates = list.filter((l) => l.status === 'online' && l.free > 0);
  candidates.sort((a, b) => b.free / b.distanceM - a.free / a.distanceM);
  if (candidates[0]) candidates[0].recommended = true;
  list.sort((a, b) => a.distanceM - b.distanceM);
  return list;
}

/** Acepta un snapshot solo si es más nuevo (evita que un mensaje atrasado pise uno reciente). */
function acceptSnapshot(lotId, snap, url) {
  const c = cache[lotId];
  if (!c) return false;
  const prev = c.snapshot;
  const sameEpoch = prev && prev.epoch === snap.epoch;
  if (sameEpoch && snap.version < prev.version) {
    logEvent('warn', lotId, `Snapshot fuera de orden descartado (v${snap.version} < v${prev.version})`);
    return false;
  }
  const wasStatus = statusOf(lotId);
  c.snapshot = snap;
  c.lastSeen = Date.now();
  if (url && !pinnedUrls.has(lotId) && url !== c.url) {
    logEvent('info', lotId, `Dirección del nodo registrada: ${url}`);
    c.url = url;
  }
  // Avisos de reubicación (un vehículo sin reserva ocupó un espacio reservado).
  for (const n of snap.reassignments || []) {
    const key = `${lotId}:${n.code}@${n.at}`;
    if (seenReassignments.has(key)) continue;
    seenReassignments.add(key);
    if (Date.now() - n.at > 60_000) continue; // aviso antiguo (p. ej. réplica recién iniciada): no se repite
    logEvent('warn', lotId, n.to
      ? `Vehículo sin reserva en ${n.from}: la reserva ${n.code} se reubicó en ${n.to}`
      : `Vehículo sin reserva en ${n.from}: la reserva ${n.code} quedó sin espacio (conflicto)`);
    broadcast('reassigned', { lotId, ...n });
  }
  if (wasStatus === 'offline' && prev) {
    logEvent('ok', lotId, `Reconexión: reconciliado v${prev.version} → v${snap.version} (${snap.version - prev.version} cambios ocurridos sin conexión)`);
  } else if (!prev) {
    logEvent('ok', lotId, `Nodo registrado (v${snap.version}, ${snap.free}/${snap.total} libres)`);
  }
  return true;
}

// Vigila las transiciones de estado (online → intermittent → offline) y las notifica.
setInterval(() => {
  let changed = false;
  for (const l of lots) {
    const s = statusOf(l.id);
    if (lastStatus[l.id] !== s) {
      if (lastStatus[l.id]) {
        const lvl = s === 'online' ? 'ok' : s === 'intermittent' ? 'warn' : 'error';
        logEvent(lvl, l.id, `Estado de conexión: ${lastStatus[l.id]} → ${s}`);
      }
      lastStatus[l.id] = s;
      changed = true;
    }
  }
  if (changed) broadcast('lots', allSummaries());
}, 1000);

// ── Circuit breaker por nodo ─────────────────────────────────────────────────
// closed    → las peticiones pasan; se cuentan los fallos consecutivos.
// open      → tras BREAKER_FAILS fallos seguidos: se rechaza de inmediato (503) sin
//             tocar la red, para no saturar a un nodo que ya está en problemas.
// half-open → pasado BREAKER_OPEN_MS se deja pasar UNA petición de prueba:
//             si funciona, se cierra; si falla, vuelve a abrirse.
const breakers = Object.fromEntries(lots.map((l) => [l.id, { state: 'closed', fails: 0, openedAt: 0, probing: false }]));

function breakerAllows(lotId) {
  const b = breakers[lotId];
  if (b.state === 'closed') return true;
  if (b.state === 'open') {
    if (Date.now() - b.openedAt < BREAKER_OPEN_MS) return false;
    b.state = 'half-open';
    b.probing = false;
    logEvent('info', lotId, 'Circuit breaker semiabierto: se enviará una petición de prueba');
  }
  if (b.probing) return false; // ya hay una prueba en curso
  b.probing = true;
  return true;
}

function breakerSuccess(lotId) {
  const b = breakers[lotId];
  if (b.state !== 'closed') logEvent('ok', lotId, 'Circuit breaker cerrado: el nodo vuelve a responder');
  Object.assign(b, { state: 'closed', fails: 0, probing: false });
}

function breakerFailure(lotId) {
  const b = breakers[lotId];
  b.fails += 1;
  b.probing = false;
  if (b.state === 'half-open' || (b.state === 'closed' && b.fails >= BREAKER_FAILS)) {
    b.state = 'open';
    b.openedAt = Date.now();
    logEvent('error', lotId, `Circuit breaker abierto tras ${b.fails} fallos seguidos: se rechazan peticiones durante ${BREAKER_OPEN_MS / 1000} s`);
  }
}

const breakerRetryAfter = (lotId) => Math.max(1, Math.ceil((BREAKER_OPEN_MS - (Date.now() - breakers[lotId].openedAt)) / 1000));

class CircuitOpenError extends Error {
  constructor(lotId) {
    super('Circuit breaker abierto');
    this.code = 'CIRCUIT_OPEN';
    this.retryAfter = breakerRetryAfter(lotId);
  }
}

/** Backoff exponencial con "full jitter": espera aleatoria en [0, min(tope, base·2^(n-1))]. */
const backoffDelay = (attempt) => Math.random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));

// ── Reenvío con reintentos e idempotencia ────────────────────────────────────
async function forwardWithRetry(lotId, pathName, options, label) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    // attempted = true: algún intento anterior pudo llegar al nodo (resultado incierto).
    if (!breakerAllows(lotId)) throw Object.assign(new CircuitOpenError(lotId), { attempted: attempt > 1 });
    try {
      const r = await nodeFetch(lotId, pathName, { ...options, timeoutMs: FORWARD_TIMEOUT_MS });
      // Un 5xx del nodo también cuenta como fallo; 2xx/4xx significan que el nodo está sano.
      if (r.status >= 500) throw Object.assign(new Error(`HTTP ${r.status}`), { code: 'SERVER_ERROR' });
      breakerSuccess(lotId);
      if (attempt > 1) logEvent('ok', lotId, `${label}: éxito en el intento ${attempt}`);
      return r;
    } catch (err) {
      lastErr = err;
      breakerFailure(lotId);
      logEvent('warn', lotId, `${label}: intento ${attempt}/${MAX_RETRIES} falló (${err.message})`);
      if (attempt < MAX_RETRIES) await sleep(backoffDelay(attempt));
    }
  }
  throw lastErr;
}

/** Respuesta común cuando el circuito está abierto. */
function sendCircuitOpen(res, lotId) {
  const retryAfter = breakerRetryAfter(lotId);
  res.setHeader('Retry-After', String(retryAfter));
  return sendJson(res, 503, {
    error: 'CIRCUIT_OPEN',
    retryAfterS: retryAfter,
    message: `El estacionamiento no responde. Volveremos a intentarlo en ${retryAfter} s.`,
  });
}

/** Lectura con "read-through": intenta datos frescos del nodo; si falla, usa caché. */
async function getLotDetail(lotId) {
  const l = lots.find((x) => x.id === lotId);
  let source = 'cache';
  if (statusOf(lotId) !== 'offline' && breakers[lotId].state === 'closed') {
    try {
      const r = await nodeFetch(lotId, '/snapshot', { timeoutMs: 1500 });
      if (r.ok) {
        acceptSnapshot(lotId, r.data);
        source = 'node';
      }
    } catch { /* se usa la caché */ }
  }
  const c = cache[lotId];
  return {
    ...lotSummary(l),
    aisles: l.aisles,
    source,
    spaces: statusOf(lotId) === 'offline' ? [] : (c.snapshot?.spaces ?? []),
  };
}

// ── Coordinación entre réplicas: líder e informe de SLO del clúster ──────────
// Tarea que debe hacerse UNA sola vez en todo el clúster: juntar las métricas de todas
// las réplicas y evaluar los SLO. Solo la ejecuta la réplica líder.
const peerKey = NODE_KEYS_SECRET ? deriveNodeKey(NODE_KEYS_SECRET, 'gateway-peer') : '';
let election = { mode: 'local', isLeader: true, leader: GATEWAY_ID, term: 0 };
let lastReport = null;

async function peerTargets() {
  if (!GATEWAY_PEERS_DNS) return [SELF_URL];
  const [host, port = '3000'] = GATEWAY_PEERS_DNS.split(':');
  try {
    const addrs = await dns.lookup(host, { all: true, family: 4 });
    return addrs.length ? addrs.map((a) => `http://${a.address}:${port}`) : [SELF_URL];
  } catch {
    return [SELF_URL];
  }
}

async function buildSloReport() {
  const targets = await peerTargets();
  const windows = await Promise.all(targets.map(async (t) => {
    if (t === SELF_URL) return metrics.localWindow();
    try {
      const headers = peerKey ? signedHeaders(peerKey, 'gateway', 'GET', '/internal/metrics', undefined) : {};
      const r = await fetchJson(`${t}/internal/metrics`, { headers, timeoutMs: 1500 });
      return r.ok ? r.data : null;
    } catch {
      return null;
    }
  }));
  const ok = windows.filter(Boolean);
  const rep = {
    ...metrics.report(ok), generatedAt: Date.now(),
    leader: GATEWAY_ID, term: election.term, replicas: ok.length, replicasTotal: targets.length,
  };
  for (const ind of rep.indicators) {
    const before = lastReport?.indicators.find((x) => x.kind === ind.kind);
    if (before?.met !== false && !ind.met && ind.requests > 0) {
      logEvent('warn', null, `SLO incumplido (${ind.name}): disponibilidad ${ind.availability?.toFixed(2)} %, p95 ≤ ${ind.p95} ms, p99 ≤ ${ind.p99} ms`);
    } else if (before?.met === false && ind.met) {
      logEvent('ok', null, `SLO recuperado (${ind.name})`);
    }
  }
  lastReport = rep;
  return rep;
}

setInterval(() => { if (election.isLeader) buildSloReport().catch(() => {}); }, SLO_INTERVAL_MS).unref();

/** Clasifica una petición para los indicadores: lectura, reserva o ninguna. */
function sliKind(method, p) {
  if (!p.startsWith('/api/') || p === '/api/events' || p.startsWith('/api/admin/') || p === '/api/slo' || p === '/api/cluster') return null;
  if (method === 'POST' && /\/reservations$/.test(p)) return 'reserve';
  return method === 'GET' ? 'read' : null;
}

// ── Archivos estáticos ───────────────────────────────────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname === '/admin' ? 'admin.html' : pathname.slice(1);
  const file = path.normalize(path.join(paths.public, rel));
  if (!file.startsWith(paths.public)) return sendJson(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// ── API ──────────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const readBody = async () => {
    const raw = await readRaw(req);
    return raw ? JSON.parse(raw) : {};
  };
  // Medición para los SLO: latencia y resultado de cada petición de la API pública.
  const kind = sliKind(req.method, p);
  if (kind) {
    const t0 = performance.now();
    res.on('finish', () => {
      // Un 503 por estacionamiento sin conexión o circuito abierto es un rechazo por diseño
      // (se elige consistencia), no una caída del servicio.
      const ok = res.statusCode < 500 || (kind === 'reserve' && res.statusCode === 503);
      metrics.record(kind, performance.now() - t0, ok);
    });
  }
  try {
    if (p.startsWith('/api/') && p !== '/api/events' && Math.random() < FAULT_RATE) {
      return sendJson(res, 500, { error: 'FALLO_SIMULADO', version: APP_VERSION, pod: GATEWAY_ID });
    }
    // Métricas de esta réplica, para que la líder calcule los SLO del clúster.
    if (req.method === 'GET' && p === '/internal/metrics') {
      if (peerKey) {
        const why = verifySignature(peerKey, req, p, '');
        if (why) return sendJson(res, 401, { error: 'UNAUTHORIZED', message: why });
      }
      return sendJson(res, 200, metrics.localWindow());
    }
    if (req.method === 'GET' && p === '/api/cluster') {
      const { mode, isLeader, leader, term } = election;
      return sendJson(res, 200, { gatewayId: GATEWAY_ID, mode, isLeader, leader, term });
    }
    if (req.method === 'GET' && p === '/api/slo') {
      if (election.isLeader) {
        const fresh = lastReport && Date.now() - lastReport.generatedAt < 5000;
        return sendJson(res, 200, fresh ? lastReport : await buildSloReport());
      }
      // Las demás réplicas reenvían la consulta a la líder (una sola vez, sin bucles).
      if (election.leaderUrl && !req.headers['x-parkspot-proxied']) {
        try {
          const r = await fetchJson(`${election.leaderUrl}/api/slo`, { headers: { 'X-ParkSpot-Proxied': '1' }, timeoutMs: 2000 });
          return sendJson(res, r.status, r.data);
        } catch { /* la líder no responde */ }
      }
      return sendJson(res, 503, { error: 'NO_LEADER', message: 'Todavía no hay una réplica líder que calcule los SLO.' });
    }
    if (req.method === 'GET' && p === '/api/version') {
      return sendJson(res, 200, { version: APP_VERSION, pod: GATEWAY_ID });
    }
    // Heartbeat de un nodo
    if (req.method === 'POST' && p === '/internal/sync') {
      const raw = await readRaw(req);
      const keyId = String(req.headers['x-parkspot-key'] || '').toUpperCase();
      if (NODE_KEYS_SECRET) {
        // El heartbeat debe estar firmado con la clave del nodo que dice ser.
        const why = !nodeKeys[keyId] ? 'nodo desconocido' : verifySignature(nodeKeys[keyId], req, p, raw);
        if (why) {
          logEvent('error', nodeKeys[keyId] ? keyId : null, `Heartbeat rechazado (${why}) desde ${clientIp(req)}`);
          return sendJson(res, 401, { error: 'UNAUTHORIZED', message: why });
        }
      }
      const { snapshot, heartbeat, url: nodeUrl } = JSON.parse(raw || '{}');
      // Heartbeat ligero: solo confirma que el nodo sigue vivo y en qué versión está.
      if (!snapshot && heartbeat?.lotId && cache[heartbeat.lotId]) {
        if (NODE_KEYS_SECRET && heartbeat.lotId !== keyId) return sendJson(res, 403, { error: 'FORBIDDEN' });
        const c = cache[heartbeat.lotId];
        if (c.snapshot && c.snapshot.epoch === heartbeat.epoch && c.snapshot.version === heartbeat.version) {
          const was = statusOf(heartbeat.lotId);
          c.lastSeen = Date.now();
          if (was !== 'online') broadcast('lots', allSummaries());
          return sendJson(res, 200, { ok: true });
        }
        // Esta réplica no tiene esa versión (es nueva o perdió un snapshot): pide el estado completo.
        return sendJson(res, 200, { ok: true, needSnapshot: true });
      }
      if (!snapshot?.lotId || !cache[snapshot.lotId]) return sendJson(res, 400, { error: 'lotId desconocido' });
      if (NODE_KEYS_SECRET && snapshot.lotId !== keyId) {
        logEvent('error', keyId, `Heartbeat rechazado: el nodo ${keyId} intentó publicar datos de ${snapshot.lotId}`);
        return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Un nodo solo puede publicar su propio estacionamiento.' });
      }
      if (acceptSnapshot(snapshot.lotId, snapshot, nodeUrl)) {
        broadcast('lot', { id: snapshot.lotId, version: snapshot.version, spaces: snapshot.spaces });
        broadcast('lots', allSummaries());
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/events') {
      const ip = clientIp(req);
      const open = sseByIp.get(ip) || 0;
      if (open >= SSE_MAX_PER_IP || sseClients.size >= SSE_MAX_TOTAL) {
        return sendTooMany(res, 5, 'Demasiadas conexiones en tiempo real abiertas desde este cliente.');
      }
      sseByIp.set(ip, open + 1);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: lots\ndata: ${JSON.stringify(allSummaries())}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      res.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
        const n = (sseByIp.get(ip) || 1) - 1;
        if (n > 0) sseByIp.set(ip, n); else sseByIp.delete(ip);
      });
      return;
    }
    // Limitación de tasa para el resto de la API pública.
    if (p.startsWith('/api/')) {
      const wait = takeToken(clientIp(req));
      if (wait) return sendTooMany(res, wait, 'Demasiadas solicitudes seguidas. Espera un momento e inténtalo de nuevo.');
    }

    if (req.method === 'GET' && p === '/api/lots') return sendJson(res, 200, allSummaries());

    let m = p.match(/^\/api\/lots\/(\w+)$/);
    if (m && req.method === 'GET') {
      const id = m[1].toUpperCase();
      if (!cache[id]) return sendJson(res, 404, { error: 'NOT_FOUND' });
      return sendJson(res, 200, await getLotDetail(id));
    }

    // Crear reserva → se reenvía al nodo dueño del espacio
    m = p.match(/^\/api\/lots\/(\w+)\/reservations$/);
    if (m && req.method === 'POST') {
      const id = m[1].toUpperCase();
      if (!cache[id]) return sendJson(res, 404, { error: 'NOT_FOUND' });
      const body = await readBody();
      if (!body.spaceId) return sendJson(res, 400, { error: 'BAD_REQUEST', message: 'Falta spaceId' });
      // La clave puede llegar en el cuerpo o en la cabecera estándar Idempotency-Key.
      body.idempotencyKey ||= req.headers['idempotency-key'] || crypto.randomUUID();
      // Fail-fast (circuit breaker simple): no se intenta contactar un nodo sin conexión.
      if (statusOf(id) === 'offline') {
        logEvent('error', id, `Reserva de ${body.spaceId} rechazada: estacionamiento sin conexión`);
        return sendJson(res, 503, { error: 'LOT_UNAVAILABLE', message: 'El estacionamiento no está conectado. La reserva no está disponible por ahora.' });
      }
      if (breakers[id].state === 'open' && Date.now() - breakers[id].openedAt < BREAKER_OPEN_MS) {
        logEvent('warn', id, `Reserva de ${body.spaceId} rechazada al instante: circuit breaker abierto`);
        return sendCircuitOpen(res, id);
      }
      try {
        const r = await forwardWithRetry(id, '/reservations', { method: 'POST', body }, `Reserva ${body.spaceId}`);
        if (r.status === 201) logEvent('ok', id, `Reserva confirmada ${r.data.code} (espacio ${body.spaceId})`);
        else if (r.status === 200 && r.data?.replayed) logEvent('ok', id, `Reintento idempotente: se devolvió la reserva existente ${r.data.code} (sin duplicar)`);
        else if (r.status === 409 && r.data?.error === 'USER_LIMIT') logEvent('warn', id, `Límite de reservas activas alcanzado por ${body.userId}`);
        else if (r.status === 409) logEvent('warn', id, `Conflicto: ${r.data.message}`);
        else if (r.status === 422) logEvent('warn', id, `Clave de idempotencia reutilizada para otra solicitud (${body.spaceId})`);
        return sendJson(res, r.status, r.data);
      } catch (err) {
        // Si el circuito se abrió antes del primer intento, la reserva nunca llegó al nodo.
        if (err.code === 'CIRCUIT_OPEN' && !err.attempted) return sendCircuitOpen(res, id);
        logEvent('error', id, `Reserva de ${body.spaceId} sin confirmar tras ${MAX_RETRIES} intentos`);
        return sendJson(res, 504, {
          error: 'UNCERTAIN',
          idempotencyKey: body.idempotencyKey,
          message: 'No pudimos confirmar con el estacionamiento. Reintenta: tu solicitud no se duplicará.',
        });
      }
    }

    // Check-in: el conductor registra su llegada (en la vida real, un QR en la entrada).
    m = p.match(/^\/api\/lots\/(\w+)\/reservations\/([\w-]+)\/checkin$/);
    if (m && req.method === 'POST') {
      const id = m[1].toUpperCase();
      if (!cache[id]) return sendJson(res, 404, { error: 'NOT_FOUND' });
      if (statusOf(id) === 'offline') return sendJson(res, 503, { error: 'LOT_UNAVAILABLE', message: 'El estacionamiento no está conectado. Intenta más tarde.' });
      try {
        const r = await forwardWithRetry(id, `/reservations/${m[2]}/checkin`, { method: 'POST' }, `Check-in ${m[2]}`);
        if (r.ok && !r.data?.alreadyCheckedIn) logEvent('ok', id, `Check-in de la reserva ${m[2]} (espacio ${r.data.spaceId})`);
        return sendJson(res, r.status, r.data);
      } catch (err) {
        if (err.code === 'CIRCUIT_OPEN' && !err.attempted) return sendCircuitOpen(res, id);
        return sendJson(res, 504, { error: 'UNCERTAIN', message: 'No pudimos contactar al estacionamiento. Intenta de nuevo.' });
      }
    }

    m = p.match(/^\/api\/lots\/(\w+)\/reservations\/([\w-]+)$/);
    if (m && (req.method === 'DELETE' || req.method === 'GET')) {
      const id = m[1].toUpperCase();
      if (!cache[id]) return sendJson(res, 404, { error: 'NOT_FOUND' });
      if (statusOf(id) === 'offline') return sendJson(res, 503, { error: 'LOT_UNAVAILABLE', message: 'El estacionamiento no está conectado. Intenta más tarde.' });
      try {
        const r = await forwardWithRetry(id, `/reservations/${m[2]}`, { method: req.method }, `${req.method === 'DELETE' ? 'Cancelación' : 'Consulta'} ${m[2]}`);
        if (req.method === 'DELETE' && r.ok) logEvent('ok', id, r.data?.alreadyCancelled ? `Reserva ${m[2]} ya estaba cancelada (reintento idempotente)` : `Reserva ${m[2]} cancelada`);
        return sendJson(res, r.status, r.data);
      } catch (err) {
        if (err.code === 'CIRCUIT_OPEN' && !err.attempted) return sendCircuitOpen(res, id);
        return sendJson(res, 504, { error: 'UNCERTAIN', message: 'No pudimos contactar al estacionamiento. Intenta de nuevo.' });
      }
    }

    // ── Panel de simulación (requiere ADMIN_TOKEN si está configurado) ──
    if (p.startsWith('/api/admin/') && ADMIN_TOKEN) {
      const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(given, ADMIN_TOKEN)) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="parkspot-admin"');
        return sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Se requiere el token de administración.' });
      }
    }
    if (req.method === 'GET' && p === '/api/admin/nodes') {
      const nodes = await Promise.all(lots.map(async (l) => {
        let mode = null;
        let heartbeats = null;
        try {
          const r = await nodeFetch(l.id, '/admin/state', { timeoutMs: 800 });
          mode = r.data?.mode ?? null;
          heartbeats = r.data?.heartbeats ?? null;
        } catch { /* proceso caído */ }
        const b = breakers[l.id];
        return { ...lotSummary(l), mode, processUp: mode !== null, url: cache[l.id].url, breaker: { state: b.state, fails: b.fails }, heartbeats };
      }));
      const { mode, isLeader, leader, term } = election;
      return sendJson(res, 200, { gatewayId: GATEWAY_ID, cluster: { mode, isLeader, leader, term }, nodes, events: events.slice(-80) });
    }

    m = p.match(/^\/api\/admin\/nodes\/(\w+)\/network$/);
    if (m && req.method === 'POST') {
      const id = m[1].toUpperCase();
      if (!cache[id]) return sendJson(res, 404, { error: 'NOT_FOUND' });
      const { mode } = await readBody();
      try {
        const r = await nodeFetch(id, '/admin/network', { method: 'POST', body: { mode }, timeoutMs: 1500 });
        logEvent('info', id, `Simulación: red del nodo cambiada a "${mode}"`);
        return sendJson(res, r.status, r.data);
      } catch {
        return sendJson(res, 502, { error: 'El proceso del nodo no responde (¿está detenido?)' });
      }
    }

    m = p.match(/^\/api\/admin\/nodes\/(\w+)\/intruder$/);
    if (m && req.method === 'POST') {
      const id = m[1].toUpperCase();
      if (!cache[id]) return sendJson(res, 404, { error: 'NOT_FOUND' });
      const body = await readBody();
      try {
        const r = await nodeFetch(id, '/admin/intruder', { method: 'POST', body, timeoutMs: 1500 });
        if (r.ok) logEvent('info', id, `Simulación: un vehículo sin reserva ocupa el espacio ${r.data.from || r.data.spaceId}`);
        return sendJson(res, r.status, r.data);
      } catch {
        return sendJson(res, 502, { error: 'El proceso del nodo no responde (¿está detenido?)' });
      }
    }

    // Demostración de concurrencia: dos usuarios reservan el mismo espacio a la vez.
    m = p.match(/^\/api\/admin\/nodes\/(\w+)\/conflict-demo$/);
    if (m && req.method === 'POST') {
      const id = m[1].toUpperCase();
      const detail = await getLotDetail(id);
      const free = detail.spaces.filter((s) => s.status === 'libre');
      if (!free.length) return sendJson(res, 409, { error: 'No hay espacios libres para la demostración' });
      const space = free[Math.floor(Math.random() * free.length)];
      logEvent('info', id, `Demo de concurrencia: usuarios "Ana" y "Luis" reservan ${space.id} simultáneamente`);
      // Cada demo usa identificadores de usuario nuevos para no chocar con el límite de reservas por usuario.
      const run = crypto.randomBytes(3).toString('hex');
      const attempt = (user) => fetchJson(`http://localhost:${PORT}/api/lots/${id}/reservations`, {
        method: 'POST', timeoutMs: 15000,
        body: { spaceId: space.id, userId: `demo-${user.toLowerCase()}-${run}`, arrivalTime: Date.now() + 30 * 60_000, idempotencyKey: crypto.randomUUID() },
      }).then((r) => ({ user, status: r.status, data: r.data })).catch((e) => ({ user, status: 0, data: { message: e.message } }));
      const results = await Promise.all([attempt('Ana'), attempt('Luis')]);
      return sendJson(res, 200, { spaceId: space.id, results });
    }

    if (req.method === 'GET') return serveStatic(req, res, p);
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    log('Error:', err.message);
    return sendJson(res, 500, { error: 'INTERNAL', message: err.message });
  }
});

election = startLeaderElection({
  identity: GATEWAY_ID,
  url: SELF_URL,
  log,
  onChange: (s) => logEvent('info', null, s.isLeader
    ? `Réplica ${GATEWAY_ID} elegida líder (término ${s.term}): calcula los SLO del clúster`
    : `Líder actual: ${s.leader ?? 'ninguna'}`),
});

// Apagado ordenado (en Kubernetes el proceso es el PID 1 y sin esto ignora SIGTERM).
async function shutdown() {
  log('Apagando: se libera el liderazgo y se cierran las conexiones');
  await election.release?.();
  for (const c of sseClients) c.end();
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => {
  log(`Gateway escuchando en http://localhost:${PORT} · nodos: ${Object.entries(nodeUrls).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  if (!NODE_KEYS_SECRET) log('AVISO: sin NODE_KEYS_SECRET, los heartbeats no se autentican (solo para desarrollo).');
  if (!ADMIN_TOKEN) log('AVISO: sin ADMIN_TOKEN, el panel de administración es público (solo para desarrollo).');
});
