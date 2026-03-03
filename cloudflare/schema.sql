-- ADS-B messages table for Cloudflare D1
CREATE TABLE IF NOT EXISTS adsb_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    icao        TEXT    NOT NULL,
    callsign    TEXT,
    altitude    INTEGER,
    lat         REAL,
    lon         REAL,
    speed       REAL,
    heading     REAL,
    vrate       INTEGER,
    squawk      TEXT,
    timestamp   TEXT    NOT NULL,
    received_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Index for efficient queries by ICAO address and time
CREATE UNIQUE INDEX IF NOT EXISTS idx_adsb_icao_timestamp ON adsb_messages (icao, timestamp);
CREATE INDEX IF NOT EXISTS idx_adsb_received   ON adsb_messages (received_at);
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