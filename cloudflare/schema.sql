-- ADS-B messages table for Cloudflare D1
CREATE TABLE IF NOT EXISTS adsb_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    icao        TEXT    NOT NULL,
    altitude    INTEGER,
    lat         REAL,
    lon         REAL,
    timestamp   TEXT    NOT NULL
);

-- Index for efficient queries by ICAO address and time
CREATE UNIQUE INDEX IF NOT EXISTS idx_adsb_icao_timestamp ON adsb_messages (icao, timestamp);
CREATE INDEX IF NOT EXISTS idx_adsb_timestamp ON adsb_messages (timestamp);

-- Latest consolidated state per aircraft (upserted by the worker on each POST)
CREATE TABLE IF NOT EXISTS aircraft_latest (
    icao        TEXT PRIMARY KEY,
    callsign    TEXT,
    altitude    INTEGER,
    lat         REAL,
    lon         REAL,
    speed       REAL,
    heading     REAL,
    vrate       INTEGER,
    squawk      TEXT,
    timestamp   TEXT    NOT NULL,
    updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    position_updated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_latest_updated ON aircraft_latest (updated_at);
CREATE INDEX IF NOT EXISTS idx_latest_position_updated ON aircraft_latest (position_updated_at);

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
