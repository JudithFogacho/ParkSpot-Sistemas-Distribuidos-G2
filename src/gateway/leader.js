// ─────────────────────────────────────────────────────────────────────────────
// ELECCIÓN DE LÍDER ENTRE RÉPLICAS DEL GATEWAY (arrendamiento / Lease de Kubernetes)
//
// Las réplicas compiten por un objeto Lease (coordination.k8s.io/v1). Lo guarda etcd,
// que usa Raft, así que la escritura es consistente aunque haya particiones.
//  - Quien tiene el Lease lo renueva cada RETRY_PERIOD. Si no logra renovar durante
//    RENEW_DEADLINE, deja de ser líder ANTES de que el Lease caduque (LEASE_DURATION):
//    así nunca hay dos líderes a la vez (split brain).
//  - Las demás réplicas lo toman solo cuando el Lease caducó.
//  - Toda escritura usa resourceVersion (concurrencia optimista): si dos réplicas
//    intentan tomarlo a la vez, una recibe 409 y pierde.
//  - leaseTransitions funciona como token de exclusión (fencing): sube con cada
//    cambio de líder y acompaña las tareas del líder.
// Sin Kubernetes (LEADER_ELECTION distinto de "k8s") hay una sola réplica: es líder.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import https from 'node:https';

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const LEASE_DURATION_S = Number(process.env.LEASE_DURATION_S || 15);
const RENEW_DEADLINE_MS = Number(process.env.LEASE_RENEW_DEADLINE_MS || 10_000);
const RETRY_PERIOD_MS = Number(process.env.LEASE_RETRY_PERIOD_MS || 2000);
const LEASE_NAME = process.env.LEASE_NAME || 'parkspot-gateway-leader';

// Formato MicroTime de Kubernetes: RFC 3339 con 6 decimales.
const microTime = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');

export function startLeaderElection({ identity, url, log, onChange }) {
  const state = { mode: 'local', isLeader: true, leader: identity, leaderUrl: url, term: 0, lastRenew: Date.now(), release: async () => {} };
  if (process.env.LEADER_ELECTION !== 'k8s') return state;

  let token; let ca; let ns;
  try {
    token = fs.readFileSync(`${SA_DIR}/token`, 'utf8');
    ca = fs.readFileSync(`${SA_DIR}/ca.crt`);
    ns = fs.readFileSync(`${SA_DIR}/namespace`, 'utf8').trim();
  } catch {
    log('Elección de líder: no hay credenciales de Kubernetes; esta réplica actúa sola como líder.');
    return state;
  }
  Object.assign(state, { mode: 'k8s', isLeader: false, leader: null, leaderUrl: null });
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT || 443;
  const base = `/apis/coordination.k8s.io/v1/namespaces/${ns}/leases`;

  const api = (method, path, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = https.request({
      host, port, method, path, ca, timeout: 3000,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });

  const set = (isLeader, lease) => {
    const leader = lease?.spec?.holderIdentity ?? null;
    const changed = isLeader !== state.isLeader || leader !== state.leader;
    Object.assign(state, {
      isLeader,
      leader,
      leaderUrl: lease?.metadata?.annotations?.['parkspot/leader-url'] ?? null,
      term: lease?.spec?.leaseTransitions ?? state.term,
    });
    if (changed) {
      log(isLeader ? `Elección de líder: esta réplica es la LÍDER (término ${state.term})` : `Elección de líder: líder actual ${leader ?? 'ninguno'}`);
      onChange?.(state);
    }
  };

  const spec = (transitions, acquire) => ({
    holderIdentity: identity,
    leaseDurationSeconds: LEASE_DURATION_S,
    acquireTime: acquire,
    renewTime: microTime(),
    leaseTransitions: transitions,
  });

  async function tick() {
    try {
      const got = await api('GET', `${base}/${LEASE_NAME}`);
      if (got.status === 404) {
        const created = await api('POST', base, {
          apiVersion: 'coordination.k8s.io/v1', kind: 'Lease',
          metadata: { name: LEASE_NAME, annotations: { 'parkspot/leader-url': url } },
          spec: spec(0, microTime()),
        });
        if (created.status === 201) { state.lastRenew = Date.now(); set(true, created.body); }
        return;
      }
      if (got.status !== 200) throw new Error(`HTTP ${got.status}`);
      const lease = got.body;
      const holder = lease.spec.holderIdentity;
      const renewedAt = Date.parse(lease.spec.renewTime || 0);
      const expired = Date.now() > renewedAt + (lease.spec.leaseDurationSeconds || LEASE_DURATION_S) * 1000;

      if (holder === identity) {
        lease.spec.renewTime = microTime();
        const r = await api('PUT', `${base}/${LEASE_NAME}`, lease);
        if (r.status === 200) { state.lastRenew = Date.now(); set(true, r.body); } else set(false, lease);
      } else if (expired) {
        // El líder anterior no renovó a tiempo: se toma el Lease (y sube el término).
        lease.spec = spec((lease.spec.leaseTransitions || 0) + 1, microTime());
        lease.metadata.annotations = { ...(lease.metadata.annotations || {}), 'parkspot/leader-url': url };
        const r = await api('PUT', `${base}/${LEASE_NAME}`, lease);
        if (r.status === 200) { state.lastRenew = Date.now(); set(true, r.body); } else set(false, lease);
      } else {
        set(false, lease);
      }
    } catch (err) {
      log(`Elección de líder: error con la API de Kubernetes (${err.message})`);
    } finally {
      // Si somos líder pero no hemos podido renovar dentro del plazo, renunciamos ya.
      if (state.isLeader && Date.now() - state.lastRenew > RENEW_DEADLINE_MS) {
        log('Elección de líder: no se pudo renovar a tiempo; se renuncia al liderazgo');
        set(false, null);
      }
    }
  }
  // Al apagarse (SIGTERM), la líder libera el Lease para que otra réplica lo tome en
  // segundos en lugar de esperar a que caduque.
  let stopped = false;
  state.release = async () => {
    stopped = true;
    if (!state.isLeader) return;
    try {
      const got = await api('GET', `${base}/${LEASE_NAME}`);
      if (got.status === 200 && got.body.spec.holderIdentity === identity) {
        got.body.spec.leaseDurationSeconds = 1;
        got.body.spec.renewTime = microTime(Date.now() - 2000);
        await api('PUT', `${base}/${LEASE_NAME}`, got.body);
        log('Elección de líder: liderazgo liberado al apagar');
      }
    } catch { /* si falla, el Lease caducará solo */ }
  };
  tick();
  const timer = setInterval(() => { if (!stopped) tick(); }, RETRY_PERIOD_MS);
  timer.unref();
  return state;
}
