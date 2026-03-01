/**
 * Igapó XYZ — Cloudflare Worker
 *
 * Receives batched ADS-B messages from the Python reader and stores them
 * in a Cloudflare D1 (serverless SQLite) database.
 *
 * Endpoints:
 *   POST /api/adsb         — Insert a batch of ADS-B messages
 *   GET  /api/adsb         — Query recent messages (last 5 minutes by default)
 *   GET  /health           — Health check
 *   GET  /api/adsb/latest  — Latest position per aircraft (for the map)
 *   GET  /api/adsb/export  — Download last 24h of messages as CSV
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

    // --- CSV export of last 24h messages ---
    if (url.pathname === "/api/adsb/export") {
      return handleExportCsv(env);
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
  // Only insert messages with lat and lon
  const insertStmts = messages
    .filter((m) => m.lat != null && m.lon != null)
    .map((m) =>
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
           updated_at = datetime('now')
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

  const aircrafts = await getAircrafts(env);

  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM aircraft_latest
       WHERE updated_at >= datetime('now', ?)
         AND lat IS NOT NULL
       ORDER BY callsign IS NULL, callsign
       LIMIT ?`
    )
      .bind(`-${Math.abs(minutes)} minutes`, limit)
      .all();

    // Enrich results with aircraft info from the lookup table
    const enriched = results.map((r) => {
      const info = aircrafts[r.icao?.toUpperCase()] ?? {};
      return {
        ...r,
        registration: info.r ?? null,
        type: info.t ?? null,
        description: info.d ?? null,
      };
    });

    return json({ count: enriched.length, aircraft: enriched });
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
         AND timestamp >= datetime('now', ?)
         AND lat IS NOT NULL AND lon IS NOT NULL
       ORDER BY timestamp ASC
       LIMIT 10000`
    )
      .bind(icao, `-${Math.abs(minutes)} minutes`)
      .all();

    // Filter points to only include the latest continuous trip
    const GAP_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes
    let startIndex = 0;

    for (let i = 1; i < results.length; i++) {
      const prevTime = new Date(results[i - 1].timestamp).getTime();
      const currTime = new Date(results[i].timestamp).getTime();
      
      if (currTime - prevTime > GAP_THRESHOLD_MS) {
        // Found a large gap, assume the new trip starts here
        startIndex = i;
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
        "Content-Encoding": "gzip",
        "Access-Control-Allow-Origin": "*",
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
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

async function getAircrafts(env) {
  const cache = caches.default;
  const cacheKey = new Request("https://fake-host/aircrafts.json");

  // Try cache first
  let response = await cache.match(cacheKey);
  if (response) {
    return response.json();
  }

  // Cache miss — fetch from R2
  const obj = await env.BUCKET.get("aircrafts.json");
  const data = await obj.json();

  // Store in cache for 24 hours
  response = new Response(JSON.stringify(data), {
    headers: { "Cache-Control": "s-maxage=86400" },
  });

  await cache.put(cacheKey, response.clone());
  return data;
}
