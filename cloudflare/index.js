/**
 * Igapó XYZ — Cloudflare Worker
 *
 * Receives batched ADS-B messages from the Python reader and stores them
 * in a Cloudflare D1 (serverless SQLite) database.
 *
 * Endpoints:
 *   POST /api/adsb             — Insert a batch of ADS-B messages
 *   POST /api/adsb/sync-siros  — Sync ANAC SIROS scheduled flights into D1
 *   GET  /health               — Health check
 *   GET  /api/adsb/latest      — Latest position per aircraft (for the map)
 *   GET  /api/adsb/history     — Track history for a specific aircraft
 *   GET  /api/adsb/route       — Scheduled route lookup from ANAC SIROS
 *   GET  /api/adsb/export      — Download last 24h of messages as CSV
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // --- Health check ---
    if (url.pathname === "/health") {
      return json({ status: "ok" });
    }

    // --- ADS-B endpoints ---
    if (url.pathname === "/api/adsb") {
      if (request.method === "POST") {
        if (!isAuthorized(request, env)) {
          return json({ error: "Unauthorized" }, 401);
        }
        return handlePost(request, env);
      }

      return json({ error: "Method not allowed" }, 405);
    }

    // --- Manual ANAC SIROS sync ---
    if (url.pathname === "/api/adsb/sync-siros") {
      if (request.method === "POST") {
        if (!isAuthorized(request, env)) {
          return json({ error: "Unauthorized" }, 401);
        }
        return handleSyncSiros(env);
      }

      return json({ error: "Method not allowed" }, 405);
    }

    // --- Latest position per aircraft (public, for the map) ---
    if (url.pathname === "/api/adsb/latest") {
      return handleGetLatest(url, env);
    }

    // --- Flight history for a specific aircraft ---
    if (url.pathname === "/api/adsb/history") {
      return handleGetHistory(url, env);
    }

    // --- Scheduled route lookup (ANAC SIROS) ---
    if (url.pathname === "/api/adsb/route") {
      return handleGetRoute(url, env, ctx);
    }

    // --- CSV export of last 24h messages ---
    if (url.pathname === "/api/adsb/export") {
      return handleExportCsv(env);
    }

    return json({ error: "Not found" }, 404);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(syncSirosWindow(env));
  },
};

function isAuthorized(request, env) {
  if (!env.API_KEY) return false;
  const authHeader = request.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  return token === env.API_KEY;
}

// ---------------------------------------------------------------------------
// POST /api/adsb — insert a batch of messages
// ---------------------------------------------------------------------------
async function handlePost(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return json({ error: "'messages' must be a non-empty array" }, 400);
  }

  // --- 1. Insert raw messages into adsb_messages (history) ---
  // Only insert messages with lat and lon
  const insertStmts = messages
    .filter((m) => m.lat != null && m.lon != null)
    .map((m) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO adsb_messages
         (icao, altitude, lat, lon, timestamp)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(
      m.icao ?? null,
      m.altitude ?? null,
      m.lat ?? null,
      m.lon ?? null,
      m.timestamp ?? new Date().toISOString()
    )
  );

  // --- 2. Upsert aircraft_latest — merges fields from all message types ---
  // position_updated_at only refreshes when lat/lon is present,
  // so the map won't show aircraft with stale coordinates.
  const latestStmts = messages
    .filter((m) => m.icao)
    .map((m) =>
      env.DB.prepare(
        `INSERT INTO aircraft_latest
           (icao, callsign, altitude, lat, lon, speed, heading, vrate, squawk, timestamp, position_updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 CASE WHEN ? IS NOT NULL AND ? IS NOT NULL THEN datetime('now') ELSE NULL END)
         ON CONFLICT(icao) DO UPDATE SET
           callsign   = COALESCE(excluded.callsign,   aircraft_latest.callsign),
           altitude   = COALESCE(excluded.altitude,   aircraft_latest.altitude),
           lat        = COALESCE(excluded.lat,        aircraft_latest.lat),
           lon        = COALESCE(excluded.lon,        aircraft_latest.lon),
           speed      = COALESCE(excluded.speed,      aircraft_latest.speed),
           heading    = COALESCE(excluded.heading,    aircraft_latest.heading),
           vrate      = COALESCE(excluded.vrate,      aircraft_latest.vrate),
           squawk     = COALESCE(excluded.squawk,     aircraft_latest.squawk),
           timestamp  = excluded.timestamp,
           position_updated_at = CASE
             WHEN excluded.lat IS NOT NULL AND excluded.lon IS NOT NULL
             THEN datetime('now')
             ELSE aircraft_latest.position_updated_at
           END
         WHERE excluded.timestamp >= aircraft_latest.timestamp`
      ).bind(
        m.icao,
        m.callsign ?? null,
        m.altitude ?? null,
        m.lat ?? null,
        m.lon ?? null,
        m.speed ?? null,
        m.heading ?? null,
        m.vrate ?? null,
        m.squawk ?? null,
        m.timestamp ?? new Date().toISOString(),
        // extra binds for the INSERT CASE check
        m.lat ?? null,
        m.lon ?? null
      )
    );

  try {
    const allStmts = [...insertStmts, ...latestStmts];
    const results = await env.DB.batch(allStmts);
    const inserted = results
      .slice(0, insertStmts.length)
      .reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
    return json({ inserted, total: messages.length });
  } catch (err) {
    return json({ error: "Database error", detail: err.message }, 500);
  }
}

// ---------------------------------------------------------------------------
// GET /api/adsb/latest — latest position per aircraft (for the map)
// ---------------------------------------------------------------------------
async function handleGetLatest(url, env) {
  let seconds = parseInt(url.searchParams.get("seconds") || "60", 10);
  if (isNaN(seconds) || seconds < 1) seconds = 60;
  if (seconds > 3600) seconds = 3600;

  const limit = Math.min(
    parseInt(url.searchParams.get("limit") || "500", 10),
    2000
  );

  try {
    const { results } = await env.DB.prepare(
      `SELECT
         al.*,
         ai.registration,
         ai.type,
         ai.description
       FROM aircraft_latest al
       LEFT JOIN aircraft_info ai ON ai.icao = al.icao
       WHERE al.position_updated_at >= datetime('now', ?)
         AND al.lat IS NOT NULL
       ORDER BY al.callsign IS NULL, al.callsign
       LIMIT ?`
    )
      .bind(`-${Math.abs(seconds)} seconds`, limit)
      .all();

    return json({ count: results.length, aircraft: results });
  } catch (err) {
    return json({ error: "Database error", detail: err.message }, 500);
  }
}

// ---------------------------------------------------------------------------
// GET /api/adsb/history — flight path for an aircraft
// ---------------------------------------------------------------------------
async function handleGetHistory(url, env) {
  const icao = url.searchParams.get("icao");
  if (!icao) {
    return json({ error: "Missing 'icao' parameter" }, 400);
  }

  // Default: last 60 minutes
  let minutes = parseInt(url.searchParams.get("minutes") || "60", 10);
  if (isNaN(minutes) || minutes < 1) minutes = 60;

  // In the API gap_minutes has a default value of 0 to return all trips
  let gapMinutes = parseInt(url.searchParams.get("gap_minutes") || "0", 10);
  if (isNaN(gapMinutes) || gapMinutes < 0) gapMinutes = 0;

  try {
    const { results } = await env.DB.prepare(
      `SELECT lat, lon, altitude, timestamp
       FROM adsb_messages
       WHERE icao = ?
         AND timestamp >= datetime('now', ?)
         AND lat IS NOT NULL AND lon IS NOT NULL
       ORDER BY timestamp ASC`
    )
      .bind(icao, `-${Math.abs(minutes)} minutes`)
      .all();

    // When gap_minutes = 0 (default), return all points.
    // Otherwise, filter to only the latest continuous trip.
    let startIndex = 0;

    if (gapMinutes > 0) {
      const GAP_THRESHOLD_MS = gapMinutes * 60 * 1000;

      for (let i = 1; i < results.length; i++) {
        const prevTime = new Date(results[i - 1].timestamp).getTime();
        const currTime = new Date(results[i].timestamp).getTime();

        if (currTime - prevTime > GAP_THRESHOLD_MS) {
          // Found a large gap, assume the new trip starts here
          startIndex = i;
        }
      }
    }

    const history = results.slice(startIndex);

    return json({ icao, count: history.length, history: history });
  } catch (err) {
    return json({ error: "Database error", detail: err.message }, 500);
  }
}

// ---------------------------------------------------------------------------
// GET /api/adsb/export — download last 24h of messages as CSV
// ---------------------------------------------------------------------------
async function handleExportCsv(env) {
  const columns = [
    "icao", "altitude", "lat", "lon", "timestamp"
  ];

  try {
    const { results } = await env.DB.prepare(
      `SELECT icao, altitude, lat, lon,
              strftime('%Y-%m-%d %H:%M:%S', timestamp) AS timestamp
       FROM adsb_messages
       WHERE timestamp >= datetime('now', '-24 hours')
       ORDER BY timestamp ASC`
    ).all();

    // Build CSV string
    const header = columns.join(",");
    const rows = results.map((r) =>
      columns.map((c) => csvEscape(r[c])).join(",")
    );
    const csv = [header, ...rows].join("\n");

    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Encoding": "gzip"
      },
    });
  } catch (err) {
    return json({ error: "Database error", detail: err.message }, 500);
  }
}

// ---------------------------------------------------------------------------
// ANAC SIROS schedule sync & route lookup
// ---------------------------------------------------------------------------
const SIROS_API_URL = "https://sas.anac.gov.br/sas/siros_api/voos";
const sirosSyncPromises = new Map();

function formatUtcRefIso(date) {
  return date.toISOString().slice(0, 10);
}

function formatSirosQueryDate(date) {
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = String(date.getUTCFullYear());
  return `${dd}${mm}${yyyy}`;
}

function parseSirosRefDate(str) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec((str || "").trim());
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function parseSirosUtcMs(str) {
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

function normalizeFlightNum(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) return "";
  return /^\d+$/.test(s) ? String(parseInt(s, 10)) : s;
}

function parseCallsign(callsign) {
  const clean = String(callsign || "").trim().toUpperCase();
  const m = /^([A-Z]{3})0*([0-9]+)$/.exec(clean);
  if (!m) return null;
  return { airline: m[1], flightNum: String(parseInt(m[2], 10)) };
}

async function syncSirosForDate(env, dateObj) {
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

async function syncSirosWindow(env) {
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

async function handleSyncSiros(env) {
  try {
    const results = await syncSirosWindow(env);
    return json({ synced: results });
  } catch (err) {
    return json({ error: "SIROS sync failed", detail: err.message }, 500);
  }
}

function pickActiveLeg(rows, nowMs) {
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

async function handleGetRoute(url, env) {
  const callsignRaw = (url.searchParams.get("callsign") || "").trim().toUpperCase();
  if (!callsignRaw) {
    return json({ error: "Missing 'callsign' parameter" }, 400);
  }

  const parsed = parseCallsign(callsignRaw);
  if (!parsed) {
    return json({ found: false, callsign: callsignRaw });
  }

  try {
    let { results } = await env.DB.prepare(
      `SELECT flight_date, airline_icao, flight_num, leg, origin_icao, dest_icao,
              dep_utc, arr_utc, equipment, service_type
       FROM scheduled_flights
       WHERE airline_icao = ? AND flight_num = ?
       ORDER BY dep_utc ASC`
    )
      .bind(parsed.airline, parsed.flightNum)
      .all();

    // Lazy-hydrate today's schedule on first click if table is empty for today
    if (results.length === 0) {
      const todayIso = formatUtcRefIso(new Date());
      const hasToday = await env.DB.prepare(
        "SELECT 1 FROM scheduled_flights WHERE flight_date = ? LIMIT 1"
      )
        .bind(todayIso)
        .first();

      if (!hasToday) {
        try {
          await syncSirosForDate(env, new Date());
          ({ results } = await env.DB.prepare(
            `SELECT flight_date, airline_icao, flight_num, leg, origin_icao, dest_icao,
                    dep_utc, arr_utc, equipment, service_type
             FROM scheduled_flights
             WHERE airline_icao = ? AND flight_num = ?
             ORDER BY dep_utc ASC`
          )
            .bind(parsed.airline, parsed.flightNum)
            .all());
        } catch (syncErr) {
          console.error("Lazy SIROS sync failed:", syncErr);
        }
      }
    }

    const leg = pickActiveLeg(results, Date.now());
    if (!leg) {
      return json({ found: false, callsign: callsignRaw });
    }

    return json({
      found: true,
      route: {
        source: "anac-siros",
        callsign: callsignRaw,
        airline_icao: leg.airline_icao,
        flight_num: leg.flight_num,
        leg: leg.leg,
        origin_icao: leg.origin_icao,
        dest_icao: leg.dest_icao,
        dep_utc: new Date(leg.dep_utc).toISOString(),
        arr_utc: new Date(leg.arr_utc).toISOString(),
        equipment: leg.equipment,
        service_type: leg.service_type,
      },
    });
  } catch (err) {
    return json({ error: "Database error", detail: err.message }, 500);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function csvEscape(value) {
  if (value == null) return "";
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json"
    },
  });
}
