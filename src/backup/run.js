// ─────────────────────────────────────────────────────────────────────────────
// RESPALDO Y RESTAURACIÓN DE LOS NODOS
//   node src/backup/run.js                 respalda todos los nodos (lo ejecuta el CronJob cada 15 min)
//   node src/backup/run.js restore UC <archivo.json>   restaura un nodo desde un respaldo
//
// Cada nodo entrega su estado completo por /admin/backup (petición firmada con su clave).
// Los respaldos se guardan en BACKUP_DIR/<ID>/<fecha>.json y se conservan los últimos RETAIN.
// RPO ante la pérdida del volumen de un nodo = periodo del CronJob (15 min).
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import { loadLots, paths, fetchJson, deriveNodeKey, signedHeaders, writeJsonAtomic, makeLogger } from '../shared/util.js';

const log = makeLogger('respaldo');
const lots = loadLots();
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(paths.root, 'backups');
const RETAIN = Number(process.env.BACKUP_RETAIN || 96); // 96 × 15 min = 24 h

// Secreto: variable de entorno o, en desarrollo, el que guarda scripts/start-all.js.
const SECRET = process.env.NODE_KEYS_SECRET
  || (fs.existsSync(path.join(paths.data, '.node-keys-secret')) ? fs.readFileSync(path.join(paths.data, '.node-keys-secret'), 'utf8').trim() : '');

const nodeUrls = Object.fromEntries(lots.map((l) => [l.id, `http://localhost:${l.port}`]));
for (const pair of (process.env.NODE_URLS || '').split(',').filter(Boolean)) {
  const [id, url] = pair.split('=');
  nodeUrls[id.trim().toUpperCase()] = url.trim();
}

const call = (lotId, method, pathName, body) => fetchJson(`${nodeUrls[lotId]}${pathName}`, {
  method, body, timeoutMs: 5000,
  headers: SECRET ? signedHeaders(deriveNodeKey(SECRET, lotId), 'backup', method, pathName, body) : {},
});

async function backupAll() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let failed = 0;
  for (const l of lots) {
    try {
      const r = await call(l.id, 'GET', '/admin/backup');
      if (!r.ok) throw new Error(`HTTP ${r.status} ${r.data?.message || ''}`);
      const dir = path.join(BACKUP_DIR, l.id);
      writeJsonAtomic(path.join(dir, `${stamp}.json`), r.data);
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
      for (const old of files.slice(0, Math.max(0, files.length - RETAIN))) fs.unlinkSync(path.join(dir, old));
      log(`${l.id}: versión ${r.data.version} guardada (${Math.min(files.length, RETAIN)} respaldos)`);
    } catch (err) {
      failed += 1;
      log(`${l.id}: no se pudo respaldar (${err.message})`);
    }
  }
  // Un fallo parcial marca el Job como fallido, pero los demás nodos quedan respaldados.
  process.exitCode = failed ? 1 : 0;
}

async function restore(lotId, file) {
  const id = String(lotId || '').toUpperCase();
  if (!nodeUrls[id] || !file) throw new Error('Uso: node src/backup/run.js restore <ID> <archivo.json>');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const r = await call(id, 'POST', '/admin/restore', { state });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${r.data?.message || ''}`);
  log(`${id}: restaurado (versión ${r.data.version}, nueva encarnación ${r.data.epoch})`);
}

const [cmd, ...args] = process.argv.slice(2);
(cmd === 'restore' ? restore(...args) : backupAll()).catch((err) => {
  log(err.message);
  process.exitCode = 1;
});
