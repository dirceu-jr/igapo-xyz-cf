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
    position_updated_at TEXT
);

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

-- Scheduled flights synced from ANAC SIROS API
CREATE TABLE IF NOT EXISTS scheduled_flights (
  flight_date   TEXT NOT NULL,     -- YYYY-MM-DD (UTC reference date)
  airline_icao  TEXT NOT NULL,     -- e.g. "GLO", "AZU", "TAM"
  flight_num    TEXT NOT NULL,     -- normalized without leading zeros, e.g. "1000", "9"
  leg           TEXT NOT NULL,     -- nr_etapa, e.g. "1"
  origin_icao   TEXT NOT NULL,     -- e.g. "SBSP"
  dest_icao     TEXT NOT NULL,     -- e.g. "SBRJ"
  dep_utc       INTEGER NOT NULL,  -- scheduled departure epoch ms (UTC)
  arr_utc       INTEGER NOT NULL,  -- scheduled arrival epoch ms (UTC)
  equipment     TEXT,              -- e.g. "B738"
  service_type  TEXT,              -- e.g. "REGULAR DE PASSAGEIROS DOMÉSTICA"
  PRIMARY KEY (flight_date, airline_icao, flight_num, leg)
);

CREATE INDEX IF NOT EXISTS idx_scheduled_lookup ON scheduled_flights (airline_icao, flight_num, dep_utc);
CREATE INDEX IF NOT EXISTS idx_scheduled_date ON scheduled_flights (flight_date);
