# Igapó XYZ

hobbyist ADS-B flight tracking system built with an **RTL-SDR + Raspberry Pi 3 B+** receiver, a **Python** SBS/Basestation reader, and a **Cloudflare Workers + D1** backend & map UI.

## Architecture

```text
RTL-SDR Dongle
   └─▶ dump1090 (TCP :30003, SBS CSV)
          └─▶ adsb_reader.py (batches messages, POST /api/adsb)
                 └─▶ Cloudflare Worker (cloudflare/index.js)
                        ├─▶ Cloudflare D1 (adsb_messages, aircraft_latest, aircraft_info)
                        └─▶ Static Map UI (cloudflare/public/)
```

## Project Structure

- `adsb_reader.py` — Connects to `dump1090` over TCP (`30003`), parses SBS `MSG` records, and uploads batches to the Worker.
- `cloudflare/index.js` — Cloudflare Worker API (`POST /api/adsb`, `GET /api/adsb/latest`, `GET /api/adsb/history`, `GET /api/adsb/export`, `GET /health`).
- `cloudflare/schema.sql` — D1 database schema (`adsb_messages`, `aircraft_latest`, `aircraft_info`).
- `cloudflare/public/` — Static web map (`index.html`, `latest.html`), airport dataset (`airports.json`), and Raspberry Pi installer (`install.sh`, `bundle.zip`).
- `prepare-aircraft-sql.mjs` — Converts `aircrafts.json` (Mictronics database) into SQL `INSERT` statements for `aircraft_info`.
- `export_airports.py` — Fetches Brazilian airports with IATA codes from OurAirports and writes `cloudflare/public/airports.json`.

---

## Prerequisites

- **Python 3.10+** (for `adsb_reader.py` and `export_airports.py`)
- **Node.js 18+** & **npm** (for Wrangler and `prepare-aircraft-sql.mjs`)
- **Cloudflare account** (for Workers & D1 deployment)
- **RTL-SDR dongle + `dump1090`** (on the receiver machine, e.g. Raspberry Pi)

---

## Local Development

### 1. Cloudflare Worker & D1

```bash
cd cloudflare
npm install

# Create local D1 tables
npx wrangler d1 execute igapo-adsb --local --file=./schema.sql

# Start the local Worker + static frontend at http://localhost:8787
npx wrangler dev
```

### 2. Python ADS-B Reader

From the repository root:

```bash
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

Create a `.env` file in the project root:

```env
WORKER_URL=http://localhost:8787/api/adsb
API_KEY=your-secret-api-key
DUMP1090_HOST=localhost
DUMP1090_PORT=30003
BATCH_INTERVAL=5
BATCH_SIZE=50
```

Run the reader (requires `dump1090` running on `DUMP1090_HOST:DUMP1090_PORT`):

```bash
# Print parsed batches without uploading
python adsb_reader.py --dry-run

# Upload batches to WORKER_URL
python adsb_reader.py
```

Optional CLI overrides:

```bash
python adsb_reader.py --host 192.168.1.50 --port 30003
```

---

## Seed Data (Optional)

### Aircraft Metadata (`aircraft_info`)

1. Export `aircrafts.json` from [Mictronics Aircraft Database](https://www.mictronics.de/aircraft-database/export.php) into the project root.
2. Generate SQL statements:

   ```bash
   node prepare-aircraft-sql.mjs
   ```

3. Import into D1:

   ```bash
   cd cloudflare
   npx wrangler d1 execute igapo-adsb --remote --file=../aircraft.sql
   ```

### Brazilian Airports (`airports.json`)

```bash
python3 export_airports.py
```

---

## Deploying to Cloudflare

1. Authenticate Wrangler (first time only):

   ```bash
   cd cloudflare
   npx wrangler login
   ```

2. Create a D1 database (if setting up your own instance) and update `database_id` in `cloudflare/wrangler.toml`:

   ```bash
   npx wrangler d1 create igapo-adsb
   ```

3. Apply the schema to the remote D1 database:

   ```bash
   npx wrangler d1 execute igapo-adsb --remote --file=./schema.sql
   ```

4. Set your production ingestion key as a Worker secret (recommended over committing it in `wrangler.toml`):

   ```bash
   npx wrangler secret put API_KEY
   ```

5. Deploy the Worker and static assets:

   ```bash
   npx wrangler deploy
   ```

---

## Raspberry Pi Receiver Setup

1. Flash **Raspberry Pi OS Lite (64-bit)** using Raspberry Pi Imager.
2. SSH into the Pi and run the installer (which compiles `dump1090`, downloads the reader bundle, sets up a Python `venv`, and installs `systemd` services):

   ```bash
   curl -sL https://igapo.xyz/install.sh | bash
   ```

3. Reboot if needed, then verify both services are running:

   ```bash
   sudo systemctl status dump1090.service
   sudo systemctl status adsb_reader.service
   ```

*(If self-hosting on your own domain, update `BUNDLE_URL` in `cloudflare/public/install.sh` and repackage `cloudflare/public/bundle.zip` with your `.env`, `requirements.txt`, and `adsb_reader.py`.)*

---

## API Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Health check |
| `POST` | `/api/adsb` | `Bearer <API_KEY>` | Ingest a batch of ADS-B messages |
| `GET` | `/api/adsb/latest` | Public | Latest aircraft positions (`?seconds=60&limit=500`) |
| `GET` | `/api/adsb/history` | Public | Track history for an aircraft (`?icao=...&minutes=60&gap_minutes=0`) |
| `GET` | `/api/adsb/export` | Public | Export last 24h of messages as CSV |

---

## Roadmap

- [x] Read ADS-B data in Python script
- [x] Upload data to Cloudflare and store in a database
- [x] Read data from Cloudflare and use it in a map
- [x] Change the direction of the aircraft on the map
- [x] Better airplane icon
- [x] Airport list
- [x] Lat/lng history when selected
- [x] When airplane goes away the trace should fade out
- [x] More colors on the airplane trace
- [x] Hide aircraft if without messages after 1 minute
- [x] Configure Raspberry Pi 3 B+ to run the Python script
- [x] Quiet mode / better log configuration on Pi
- [x] Post on TabNews
- [x] Detect when an airplane started another trip (`gap_minutes`)
- [x] Animation with flight history
- [x] Only store messages with lat/lng in `adsb_messages`
- [x] Software guide (see `GUIDE.md`)
- [x] Review `timestamp` / `received_at`
- [x] Public API / map for airplane history (by ICAO)
- [ ] Mind multiple receivers in the same area and `aircraft_latest`
- [x] Hono (https://hono.dev);
- [ ] JSON / gRPC
- [ ] Flight plan (ANAC SIROS API)
- [ ] ClickHouse
