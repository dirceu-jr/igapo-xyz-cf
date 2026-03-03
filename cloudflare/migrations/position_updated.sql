ALTER TABLE aircraft_latest ADD COLUMN position_updated_at TEXT;
CREATE INDEX IF NOT EXISTS idx_latest_position_updated ON aircraft_latest (position_updated_at);

-- Backfill existing rows so current aircraft don't vanish from the map:
UPDATE aircraft_latest SET position_updated_at = updated_at WHERE lat IS NOT NULL;
