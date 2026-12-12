// Utilidades compartidas por el gateway y los nodos de estacionamiento.
// Sin dependencias externas: solo módulos nativos de Node.js (>= 20).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const paths = {
  root: ROOT,
  config: path.join(ROOT, 'config', 'lots.json'),
  public: path.join(ROOT, 'public'),
  data: process.env.DATA_DIR || path.join(ROOT, 'data'),
};

export function loadLots() {
  return JSON.parse(fs.readFileSync(paths.config, 'utf8'));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rand = (min, max) => min + Math.random() * (max - min);

export function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}

export async function readBody(req, limit = 1_000_000) {
  const raw = await readRaw(req, limit);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('JSON inválido');
  }
}

/** Lee el cuerpo tal cual llegó (necesario para verificar firmas HMAC). */
export function readRaw(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Body demasiado grande'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * fetch con timeout. Lanza un error con code = 'TIMEOUT' o 'NETWORK'
 * cuando el otro extremo no responde (fallo parcial de red).
 */
export async function fetchJson(url, { method = 'GET', body, timeoutMs = 2500, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { status: res.status, ok: res.ok, data };
  } catch (err) {
    const e = new Error(ctrl.signal.aborted ? `Timeout tras ${timeoutMs} ms` : `Error de red: ${err.cause?.code || err.message}`);
    e.code = ctrl.signal.aborted ? 'TIMEOUT' : 'NETWORK';
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * UUID versión 7 (RFC 9562): 48 bits de tiempo Unix en ms + 74 bits aleatorios.
 * Se genera sin coordinación entre nodos y queda ordenado por fecha de creación.
 */
export function uuidv7() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let ts = BigInt(Date.now());
  for (let i = 5; i >= 0; i--) { b[i] = Number(ts & 0xffn); ts >>= 8n; }
  b[6] = (b[6] & 0x0f) | 0x70; // versión 7
  b[8] = (b[8] & 0x3f) | 0x80; // variante RFC
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ── Autenticación entre servicios (HMAC-SHA256) ──────────────────────────────
// Cada nodo tiene su propia clave, derivada de un secreto maestro que solo conoce el
// gateway: clave(UC) = HMAC(maestro, "parkspot-node:UC"). Así un nodo comprometido no
// puede hacerse pasar por otro. Cada petición firma método, ruta, hora y cuerpo.
export const MAX_CLOCK_SKEW_MS = 30_000;

export const deriveNodeKey = (master, lotId) =>
  crypto.createHmac('sha256', master).update(`parkspot-node:${lotId}`).digest('hex');

export const signRequest = (key, method, pathName, ts, body) =>
  crypto.createHmac('sha256', key).update(`${method}\n${pathName}\n${ts}\n${body}`).digest('hex');

export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Cabeceras firmadas para una petición. body es el objeto que se enviará (o undefined). */
export function signedHeaders(key, keyId, method, pathName, body) {
  const ts = String(Date.now());
  const raw = body === undefined ? '' : JSON.stringify(body);
  return { 'X-ParkSpot-Key': keyId, 'X-ParkSpot-Timestamp': ts, 'X-ParkSpot-Signature': signRequest(key, method, pathName, ts, raw) };
}

/** Comprueba la firma de una petición recibida. Devuelve null si es válida o el motivo del rechazo. */
export function verifySignature(key, req, pathName, raw) {
  const ts = Number(req.headers['x-parkspot-timestamp']);
  const sig = req.headers['x-parkspot-signature'];
  if (!ts || !sig) return 'falta la firma';
  if (Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS) return 'marca de tiempo fuera de la ventana permitida';
  if (!safeEqual(sig, signRequest(key, req.method, pathName, ts, raw))) return 'firma inválida';
  return null;
}

export function makeLogger(name) {
  const tag = `[${name}]`;
  return (...args) => console.log(new Date().toISOString().slice(11, 19), tag, ...args);
}

/** Escritura atómica: se escribe en un temporal y se renombra (evita JSON corrupto si el proceso cae). */
export function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
