/**
 * Igapó XYZ — Cloudflare Worker (Hono)
 *
 * Receives batched ADS-B messages from the Python reader and stores them
 * in a Cloudflare D1 (serverless SQLite) database.
 *
 * Endpoints:
 *   GET  /health               — Health check
 *   POST /api/adsb             — Insert a batch of ADS-B messages
 *   POST /api/adsb/sync-siros  — Sync ANAC SIROS scheduled flights into D1
 *   GET  /api/adsb/latest      — Latest position per aircraft (for the map)
 *   GET  /api/adsb/history     — Track history for a specific aircraft
 *   GET  /api/adsb/route       — Scheduled route lookup from ANAC SIROS
 *   GET  /api/adsb/export      — Download last 24h of messages as CSV
 */

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import adsbRoutes from "./routes/adsb.js";
import { syncSirosWindow } from "./services/siros.js";

const app = new Hono();

app.get("/health", (c) => c.json({ status: "ok" }));
app.route("/api/adsb", adsbRoutes);

app.notFound((c) => c.json({ error: "Not found" }, 404));

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return err.getResponse();
  }
  console.error("Unhandled worker error:", err);
  return c.json({ error: "Database error", detail: err.message }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(syncSirosWindow(env));
  },
};
