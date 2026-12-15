import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import {
  formatUtcRefIso,
  parseCallsign,
  pickActiveLeg,
  syncSirosForDate,
  syncSirosWindow,
} from "../services/siros.js";

const adsb = new Hono();

const ICAO_RE = /^[0-9A-F]{6}$/;
const MAX_HISTORY_MINUTES = 1440;

function parseUtcMs(raw) {
  if (typeof raw !== "string" || !raw.trim()) return NaN;
  const s = raw.trim();
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(normalized);
  return Date.parse(hasZone ? normalized : `${normalized}Z`);
}

function toSqliteUtcTimestamp(raw) {
  const ms = parseUtcMs(raw);
  const d = Number.isNaN(ms) ? new Date() : new Date(ms);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

const unauthorizedResponse = () =>
  new Response(JSON.stringify({ error: "Unauthorized" }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });

const requireApiKey = async (c, next) => {
  if (!c.env.API_KEY) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  return bearerAuth({
    token: c.env.API_KEY,
    noAuthenticationHeader: { message: unauthorizedResponse },
    invalidAuthenticationHeader: { message: unauthorizedResponse },
    invalidToken: { message: unauthorizedResponse },
  })(c, next);
};

// ---------------------------------------------------------------------------
// POST /api/adsb — insert a batch of messages
// ---------------------------------------------------------------------------
adsb.post("/", requireApiKey, async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return c.json({ error: "'messages' must be a non-empty array" }, 400);
  }

  // Normalize timestamps to SQLite UTC format (YYYY-MM-DD HH:MM:SS) so
  // lexicographical comparisons against datetime('now', ...) are consistent.
  const normalizedMessages = messages
    .filter((m) => m && typeof m === "object" && m.icao)
    .map((m) => ({
      ...m,
      timestamp: toSqliteUtcTimestamp(m.timestamp),
    }));

  // 1. Insert raw messages into adsb_messages (history) — only with lat/lon
  const insertStmts = normalizedMessages
    .filter((m) => m.lat != null && m.lon != null)
    .map((m) =>
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO adsb_messages
           (icao, altitude, lat, lon, timestamp)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(
        m.icao,
        m.altitude ?? null,
        m.lat ?? null,
        m.lon ?? null,
        m.timestamp
      )
    );

  // 2. Upsert aircraft_latest — merges fields from all message types.
  // position_updated_at only refreshes when lat/lon is present so stale
  // coordinates are not shown on the map.
  const latestStmts = normalizedMessages.map((m) =>
    c.env.DB.prepare(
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
       WHERE excluded.timestamp >= datetime(aircraft_latest.timestamp)`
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
      m.timestamp,
      // extra binds for the INSERT CASE check
      m.lat ?? null,
      m.lon ?? null
    )
  );

  const allStmts = [...insertStmts, ...latestStmts];
  if (allStmts.length === 0) {
    return c.json({ inserted: 0, total: messages.length });
  }

  const results = await c.env.DB.batch(allStmts);
  const inserted = results
    .slice(0, insertStmts.length)
    .reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);

  return c.json({ inserted, total: messages.length });
});

adsb.all("/", (c) => c.json({ error: "Method not allowed" }, 405));

// ---------------------------------------------------------------------------
// POST /api/adsb/sync-siros — manual ANAC SIROS schedule sync
// ---------------------------------------------------------------------------
adsb.post("/sync-siros", requireApiKey, async (c) => {
  const results = await syncSirosWindow(c.env);
  return c.json({ synced: results });
});

adsb.all("/sync-siros", (c) => c.json({ error: "Method not allowed" }, 405));

// ---------------------------------------------------------------------------
// GET /api/adsb/latest — latest position per aircraft (for the map)
// ---------------------------------------------------------------------------
adsb.get("/latest", async (c) => {
  let seconds = parseInt(c.req.query("seconds") || "60", 10);
  if (Number.isNaN(seconds) || seconds < 1) seconds = 60;
  if (seconds > 3600) seconds = 3600;

  let limit = parseInt(c.req.query("limit") || "500", 10);
  if (Number.isNaN(limit) || limit < 1) limit = 500;
  if (limit > 2000) limit = 2000;

  const { results } = await c.env.DB.prepare(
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

  c.header("Cache-Control", "public, max-age=2");
  return c.json({ count: results.length, aircraft: results });
});

// ---------------------------------------------------------------------------
// GET /api/adsb/history — flight path for an aircraft
// ---------------------------------------------------------------------------
adsb.get("/history", async (c) => {
  const icao = (c.req.query("icao") || "").trim().toUpperCase();
  if (!icao) {
    return c.json({ error: "Missing 'icao' parameter" }, 400);
  }
  if (!ICAO_RE.test(icao)) {
    return c.json({ error: "Invalid 'icao' parameter" }, 400);
  }

  let minutes = parseInt(c.req.query("minutes") || "60", 10);
  if (Number.isNaN(minutes) || minutes < 1) minutes = 60;
  if (minutes > MAX_HISTORY_MINUTES) minutes = MAX_HISTORY_MINUTES;

  let gapMinutes = parseInt(c.req.query("gap_minutes") || "0", 10);
  if (Number.isNaN(gapMinutes) || gapMinutes < 0) gapMinutes = 0;

  const { results } = await c.env.DB.prepare(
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
      const prevTime = parseUtcMs(results[i - 1].timestamp);
      const currTime = parseUtcMs(results[i].timestamp);
      if (!Number.isNaN(prevTime) && !Number.isNaN(currTime) && currTime - prevTime > GAP_THRESHOLD_MS) {
        startIndex = i;
      }
    }
  }

  const history = results.slice(startIndex);
  c.header("Cache-Control", "public, max-age=5");
  return c.json({ icao, count: history.length, history });
});

// ---------------------------------------------------------------------------
// GET /api/adsb/route — scheduled route lookup from ANAC SIROS
// ---------------------------------------------------------------------------
adsb.get("/route", async (c) => {
  const callsignRaw = (c.req.query("callsign") || "").trim().toUpperCase();
  if (!callsignRaw) {
    return c.json({ error: "Missing 'callsign' parameter" }, 400);
  }

  const parsed = parseCallsign(callsignRaw);
  if (!parsed) {
    c.header("Cache-Control", "public, max-age=60");
    return c.json({ found: false, callsign: callsignRaw });
  }

  const queryScheduled = () =>
    c.env.DB.prepare(
      `SELECT flight_date, airline_icao, flight_num, leg, origin_icao, dest_icao,
              dep_utc, arr_utc, equipment, service_type
       FROM scheduled_flights
       WHERE airline_icao = ? AND flight_num = ?
       ORDER BY dep_utc ASC`
    )
      .bind(parsed.airline, parsed.flightNum)
      .all();

  let { results } = await queryScheduled();

  // Lazy-hydrate today's schedule on first click if table is empty for today
  if (results.length === 0) {
    const todayIso = formatUtcRefIso(new Date());
    const hasToday = await c.env.DB.prepare(
      "SELECT 1 FROM scheduled_flights WHERE flight_date = ? LIMIT 1"
    )
      .bind(todayIso)
      .first();

    if (!hasToday) {
      try {
        await syncSirosForDate(c.env, new Date());
        ({ results } = await queryScheduled());
      } catch (syncErr) {
        console.error("Lazy SIROS sync failed:", syncErr);
      }
    }
  }

  const leg = pickActiveLeg(results, Date.now());
  if (!leg) {
    c.header("Cache-Control", "public, max-age=60");
    return c.json({ found: false, callsign: callsignRaw });
  }

  c.header("Cache-Control", "public, max-age=300");
  return c.json({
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
});

// ---------------------------------------------------------------------------
// GET /api/adsb/export — download last 24h of messages as CSV
// ---------------------------------------------------------------------------
adsb.get("/export", async (c) => {
  const columns = ["icao", "altitude", "lat", "lon", "timestamp"];

  const { results } = await c.env.DB.prepare(
    `SELECT icao, altitude, lat, lon,
            strftime('%Y-%m-%d %H:%M:%S', timestamp) AS timestamp
     FROM adsb_messages
     WHERE timestamp >= datetime('now', '-24 hours')
     ORDER BY timestamp ASC`
  ).all();

  const header = columns.join(",");
  const rows = results.map((r) => columns.map((col) => csvEscape(r[col])).join(","));
  const csv = [header, ...rows].join("\n");

  return c.body(csv, 200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="adsb-last-24h.csv"',
    "Cache-Control": "public, max-age=60",
  });
});

function csvEscape(value) {
  if (value == null) return "";
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

export default adsb;
