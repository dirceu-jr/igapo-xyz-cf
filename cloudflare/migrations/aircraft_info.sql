-- Aircraft info lookup table
-- Populated from aircrafts.json (ICAO ADS-B database)
-- Fields mirror the JSON structure: r=registration, t=type, d=description, f=flag

CREATE TABLE IF NOT EXISTS aircraft_info (
  icao         TEXT PRIMARY KEY,   -- 6-char uppercase hex ICAO address (e.g. "A1B2C3")
  registration TEXT,               -- e.g. "N12345", "ZS-ZWV"
  type         TEXT,               -- ICAO type code, e.g. "B738", "C172"
  description  TEXT,               -- Full name, e.g. "Boeing 737-8K5"
  flag         TEXT                -- Optional: "10" = military, null = civilian
);

CREATE INDEX IF NOT EXISTS idx_aircraft_info_icao ON aircraft_info (icao);
