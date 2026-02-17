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
CREATE INDEX IF NOT EXISTS idx_adsb_icao      ON adsb_messages (icao);
CREATE INDEX IF NOT EXISTS idx_adsb_timestamp  ON adsb_messages (timestamp);
CREATE INDEX IF NOT EXISTS idx_adsb_received   ON adsb_messages (received_at);
