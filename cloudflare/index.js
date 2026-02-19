/**
 * Igapó XYZ — Cloudflare Worker
 *
 * Receives batched ADS-B messages from the Python reader and stores them
 * in a Cloudflare D1 (serverless SQLite) database.
 *
 * Endpoints:
 *   POST /api/adsb        — Insert a batch of ADS-B messages
 *   GET  /api/adsb        — Query recent messages (last 5 minutes by default)
 *   GET  /health          — Health check
 *   GET  /api/adsb/latest — Latest position per aircraft (for the map)
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // --- Health check ---
    if (url.pathname === "/health") {
      return json({ status: "ok" });
    }

    // --- ADS-B endpoints ---
    if (url.pathname === "/api/adsb") {
      // GET is public (for the map page)
      if (request.method === "GET") {
        return handleGet(url, env);
      }

      // POST requires authentication
      if (request.method === "POST") {
        const authHeader = request.headers.get("Authorization") || "";
        const token = authHeader.replace(/^Bearer\s+/i, "");
        if (token !== env.API_KEY) {
          return json({ error: "Unauthorized" }, 401);
        }
        return handlePost(request, env);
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

    return json({ error: "Not found" }, 404);
  },
};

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
  const insertStmts = messages.map((m) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO adsb_messages
         (icao, callsign, altitude, lat, lon, speed, heading, vrate, squawk, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      m.icao ?? null,
      m.callsign ?? null,
      m.altitude ?? null,
      m.lat ?? null,
      m.lon ?? null,
      m.speed ?? null,
      m.heading ?? null,
      m.vrate ?? null,
      m.squawk ?? null,
      m.timestamp ?? new Date().toISOString()
    )
  );

  // --- 2. Upsert aircraft_latest — merges fields from all message types ---
  const latestStmts = messages
    .filter((m) => m.icao)
    .map((m) =>
      env.DB.prepare(
        `INSERT INTO aircraft_latest
           (icao, callsign, altitude, lat, lon, speed, heading, vrate, squawk, timestamp, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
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
           updated_at = datetime('now')`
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
        m.timestamp ?? new Date().toISOString()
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
// GET /api/adsb — query recent messages
// ---------------------------------------------------------------------------
async function handleGet(url, env) {
  const minutes = parseInt(url.searchParams.get("minutes") || "5", 10);
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "500", 10), 5000);

  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM adsb_messages
       WHERE received_at >= datetime('now', ? || ' minutes')
       ORDER BY received_at DESC
       LIMIT ?`
    )
      .bind(-Math.abs(minutes), limit)
      .all();

    return json({ count: results.length, messages: results });
  } catch (err) {
    return json({ error: "Database error", detail: err.message }, 500);
  }
}

// ---------------------------------------------------------------------------
// GET /api/adsb/latest — latest position per aircraft (for the map)
// ---------------------------------------------------------------------------
async function handleGetLatest(url, env) {
  let minutes = parseInt(url.searchParams.get("minutes") || "5", 10);
  if (isNaN(minutes) || minutes < 1) minutes = 5;
  if (minutes > 1440) minutes = 1440;

  const limit = Math.min(
    parseInt(url.searchParams.get("limit") || "500", 10),
    2000
  );

  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM aircraft_latest
       WHERE updated_at >= datetime('now', ? || ' minutes')
         AND lat IS NOT NULL
       ORDER BY callsign IS NULL, callsign
       LIMIT ?`
    )
      .bind(-Math.abs(minutes), limit)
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
  if (minutes > 1440) minutes = 1440; // max 24h

  try {
    const { results } = await env.DB.prepare(
      `SELECT lat, lon, altitude, timestamp
       FROM adsb_messages
       WHERE icao = ?
         AND timestamp >= datetime('now', ? || ' minutes')
         AND lat IS NOT NULL AND lon IS NOT NULL
       ORDER BY timestamp ASC`
    )
      .bind(icao, -Math.abs(minutes))
      .all();

    return json({ icao, count: results.length, history: results });
  } catch (err) {
    return json({ error: "Database error", detail: err.message }, 500);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
