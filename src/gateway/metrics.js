// ─────────────────────────────────────────────────────────────────────────────
// MÉTRICAS Y SLO
// Cada réplica del gateway mide sus peticiones en histogramas por minuto (últimos
// WINDOW_MIN minutos). Los histogramas se pueden SUMAR entre réplicas, así que la
// réplica líder junta los de todas y calcula los indicadores del clúster completo.
// ─────────────────────────────────────────────────────────────────────────────
export const BOUNDS = [5, 10, 25, 50, 100, 200, 300, 500, 800, 1000, 2000, 3000, 5000, 8000, Infinity];
const WINDOW_MIN = Number(process.env.SLO_WINDOW_MIN || 10);

// Objetivos del documento de diseño (tabla de requisitos no funcionales).
export const SLO = {
  read: { name: 'Consultas', availability: 99.9, p95: 200, p99: 500 },
  reserve: { name: 'Reservas', availability: 99.5, p95: 800, p99: 3000 },
};

const emptyHist = () => ({ total: 0, errors: 0, buckets: BOUNDS.map(() => 0) });
const slots = new Map(); // minuto → { read, reserve }

export function record(kind, ms, ok) {
  const minute = Math.floor(Date.now() / 60_000);
  if (!slots.has(minute)) {
    slots.set(minute, { read: emptyHist(), reserve: emptyHist() });
    for (const m of slots.keys()) if (m <= minute - WINDOW_MIN) slots.delete(m);
  }
  const h = slots.get(minute)[kind];
  h.total += 1;
  if (!ok) h.errors += 1;
  h.buckets[BOUNDS.findIndex((b) => ms <= b)] += 1;
}

/** Histogramas de esta réplica en la ventana (para enviarlos a la líder). */
export function localWindow() {
  const from = Math.floor(Date.now() / 60_000) - WINDOW_MIN;
  const out = { read: emptyHist(), reserve: emptyHist() };
  for (const [m, s] of slots) if (m > from) for (const k of ['read', 'reserve']) merge(out[k], s[k]);
  return out;
}

export function merge(into, h) {
  into.total += h.total;
  into.errors += h.errors;
  h.buckets.forEach((c, i) => { into.buckets[i] += c; });
  return into;
}

/** Percentil aproximado: el límite superior del cubo donde cae el percentil. */
function percentile(h, p) {
  if (!h.total) return null;
  const target = Math.ceil(h.total * p);
  let acc = 0;
  for (let i = 0; i < BOUNDS.length; i++) {
    acc += h.buckets[i];
    if (acc >= target) return BOUNDS[i];
  }
  return null;
}

/** Informe de SLO a partir de los histogramas sumados de todas las réplicas. */
export function report(windows) {
  const total = { read: emptyHist(), reserve: emptyHist() };
  for (const w of windows) for (const k of ['read', 'reserve']) merge(total[k], w[k]);
  const indicators = Object.entries(SLO).map(([k, slo]) => {
    const h = total[k];
    const availability = h.total ? 100 * (1 - h.errors / h.total) : null;
    const p95 = percentile(h, 0.95);
    const p99 = percentile(h, 0.99);
    const ok = (v, max) => v === null || v <= max;
    return {
      kind: k, name: slo.name, requests: h.total, errors: h.errors,
      availability, p95, p99, target: slo,
      met: (availability === null || availability >= slo.availability) && ok(p95, slo.p95) && ok(p99, slo.p99),
    };
  });
  return { windowMin: WINDOW_MIN, indicators };
}
