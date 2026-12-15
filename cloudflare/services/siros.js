/**
 * ANAC SIROS schedule sync & route lookup service.
 */

const SIROS_API_URL = "https://sas.anac.gov.br/sas/siros_api/voos";
const sirosSyncPromises = new Map();

export function formatUtcRefIso(date) {
  return date.toISOString().slice(0, 10);
}

export function formatSirosQueryDate(date) {
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = String(date.getUTCFullYear());
  return `${dd}${mm}${yyyy}`;
}

export function parseSirosRefDate(str) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec((str || "").trim());
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

export function parseSirosUtcMs(str) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})$/.exec((str || "").trim());
  if (!m) return null;
  return Date.UTC(
    Number(m[3]),
    Number(m[2]) - 1,
    Number(m[1]),
    Number(m[4]),
    Number(m[5]),
    0
  );
}

export function normalizeFlightNum(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) return "";
  return /^\d+$/.test(s) ? String(parseInt(s, 10)) : s;
}

export function parseCallsign(callsign) {
  const clean = String(callsign || "").trim().toUpperCase();
  const m = /^([A-Z]{3})0*([0-9]+)$/.exec(clean);
  if (!m) return null;
  return { airline: m[1], flightNum: String(parseInt(m[2], 10)) };
}

export function pickActiveLeg(rows, nowMs) {
  const BEFORE_DEP_MS = 45 * 60_000;
  const AFTER_ARR_MS = 120 * 60_000;

  const active = rows.filter(
    (r) => nowMs >= r.dep_utc - BEFORE_DEP_MS && nowMs <= r.arr_utc + AFTER_ARR_MS
  );
  if (active.length > 0) {
    active.sort((a, b) => {
      const midA = (a.dep_utc + a.arr_utc) / 2;
      const midB = (b.dep_utc + b.arr_utc) / 2;
      return Math.abs(nowMs - midA) - Math.abs(nowMs - midB);
    });
    return active[0];
  }

  // Soft fallback within +/- 4h of scheduled window (for early/late flights)
  const MAX_GAP_MS = 4 * 3600_000;
  let best = null;
  let bestDist = Infinity;
  for (const r of rows) {
    const dist =
      nowMs < r.dep_utc
        ? r.dep_utc - nowMs
        : nowMs > r.arr_utc
          ? nowMs - r.arr_utc
          : 0;
    if (dist <= MAX_GAP_MS && dist < bestDist) {
      bestDist = dist;
      best = r;
    }
  }
  return best;
}

export async function syncSirosForDate(env, dateObj) {
  const refIso = formatUtcRefIso(dateObj);
  if (sirosSyncPromises.has(refIso)) {
    return sirosSyncPromises.get(refIso);
  }

  const promise = (async () => {
    const queryDate = formatSirosQueryDate(dateObj);
    const resp = await fetch(`${SIROS_API_URL}?dataReferencia=${queryDate}`, {
      headers: { "User-Agent": "igapo-xyz/1.0" },
      signal: AbortSignal.timeout(25000),
    });
    if (!resp.ok) {
      throw new Error(`SIROS HTTP ${resp.status} for ${queryDate}`);
    }

    let payload = await resp.json();
    if (typeof payload === "string") {
      payload = JSON.parse(payload);
    }
    if (!Array.isArray(payload)) {
      throw new Error("Unexpected SIROS response payload");
    }

    const rows = [];
    for (const item of payload) {
      const flightDate = parseSirosRefDate(item.dt_referencia) || refIso;
      const airline = String(item.sg_empresa_icao || "").trim().toUpperCase();
      const flightNum = normalizeFlightNum(item.nr_voo);
      const leg = String(item.nr_etapa || "1").trim() || "1";
      const origin = String(item.sg_icao_origem || "").trim().toUpperCase();
      const dest = String(item.sg_icao_destino || "").trim().toUpperCase();
      const depMs = parseSirosUtcMs(item.dt_partida_prevista_utc);
      const arrMs = parseSirosUtcMs(item.dt_chegada_prevista_utc);

      if (!airline || !flightNum || !origin || !dest || depMs == null || arrMs == null) {
        continue;
      }

      rows.push([
        flightDate,
        airline,
        flightNum,
        leg,
        origin,
        dest,
        depMs,
        arrMs,
        String(item.sg_equipamento_icao || "").trim().toUpperCase() || null,
        String(item.ds_tipo_servico || "").trim() || null,
      ]);
    }

    // Replace rows for this date in chunks (9 rows * 10 params = 90 <= 100 D1 param limit)
    await env.DB.prepare("DELETE FROM scheduled_flights WHERE flight_date = ?")
      .bind(refIso)
      .run();

    const ROWS_PER_INSERT = 9;
    const stmts = [];
    for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
      const chunk = rows.slice(i, i + ROWS_PER_INSERT);
      const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
      const binds = chunk.flat();
      stmts.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO scheduled_flights
             (flight_date, airline_icao, flight_num, leg, origin_icao, dest_icao, dep_utc, arr_utc, equipment, service_type)
           VALUES ${placeholders}`
        ).bind(...binds)
      );
    }

    const BATCH_CHUNKS = 50;
    for (let i = 0; i < stmts.length; i += BATCH_CHUNKS) {
      await env.DB.batch(stmts.slice(i, i + BATCH_CHUNKS));
    }

    const cutoff = new Date(dateObj.getTime() - 2 * 86400_000);
    await env.DB.prepare("DELETE FROM scheduled_flights WHERE flight_date < ?")
      .bind(formatUtcRefIso(cutoff))
      .run();

    return { date: refIso, count: rows.length };
  })();

  sirosSyncPromises.set(refIso, promise);
  try {
    return await promise;
  } finally {
    sirosSyncPromises.delete(refIso);
  }
}

export async function syncSirosWindow(env) {
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 86400_000);
  const results = [];
  for (const d of [now, tomorrow]) {
    try {
      results.push(await syncSirosForDate(env, d));
    } catch (err) {
      console.error("SIROS sync error:", err);
      results.push({ date: formatUtcRefIso(d), error: err.message });
    }
  }
  return results;
}
