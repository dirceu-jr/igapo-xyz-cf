import { readFileSync, writeFileSync } from "fs";

const OUT_FILE = "aircraft.sql";

function esc(v) {
  if (v == null || v === "") return "NULL";
  return "'" + String(v).replace(/'/g, "''") + "'";
}

const data = JSON.parse(readFileSync("aircrafts.json", "utf-8"));
const entries = Object.entries(data);

const lines = entries.map(([icao, v]) =>
  `INSERT OR IGNORE INTO aircraft_info (icao, registration, type, description, flag) VALUES (${esc(icao.toUpperCase())}, ${esc(v.r)}, ${esc(v.t)}, ${esc(v.d)}, ${esc(v.f)});`
);

writeFileSync(OUT_FILE, lines.join("\n") + "\n");

console.log(`Done — wrote ${entries.length} INSERT statements to ${OUT_FILE}`);
console.log(`Run with:\n  npx wrangler d1 execute igapo-adsb --remote --file="${OUT_FILE}"`);
