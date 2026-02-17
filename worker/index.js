/**
 * Igapó XYZ — Cloudflare Worker
 *
 * Receives batched ADS-B messages from the Python reader and stores them
 * in a Cloudflare D1 (serverless SQLite) database.
 *
 * Endpoints:
 *   POST /api/adsb   — Insert a batch of ADS-B messages
 *   GET  /api/adsb   — Query recent messages (last 5 minutes by default)
 *   GET  /health     — Health check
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
      // Authenticate
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace(/^Bearer\s+/i, "");
      if (token !== env.API_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }

      if (request.method === "POST") {
        return handlePost(request, env);
      }

      if (request.method === "GET") {
        return handleGet(url, env);
      }

      return json({ error: "Method not allowed" }, 405);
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

  // Cloudflare D1 supports batched statements
  const stmts = messages.map((m) =>
    env.DB.prepare(
      `INSERT INTO adsb_messages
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

  try {
    const results = await env.DB.batch(stmts);
    const inserted = results.reduce(
      (sum, r) => sum + (r.meta?.changes ?? 0),
      0
    );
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
