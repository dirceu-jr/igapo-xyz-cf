#!/usr/bin/env python3
"""
Igapó XYZ — ADS-B Reader

Connects to dump1090's SBS/Basestation TCP output, parses aircraft messages,
batches them, and uploads to a Cloudflare Worker endpoint.

Usage:
    python adsb_reader.py                   # Normal mode (needs dump1090)
    python adsb_reader.py --simulate        # Generate fake data (no hardware)
    python adsb_reader.py --dry-run         # Print instead of uploading
    python adsb_reader.py --simulate --dry-run  # Full offline demo
"""

import argparse
import json
import logging
import os
import random
import socket
import sys
import time
from datetime import datetime, timezone
from typing import Optional

import requests
from dotenv import load_dotenv

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

load_dotenv()

WORKER_URL = os.getenv("WORKER_URL", "http://localhost:8787/api/adsb")
API_KEY = os.getenv("API_KEY", "change-me")
DUMP1090_HOST = os.getenv("DUMP1090_HOST", "localhost")
DUMP1090_PORT = int(os.getenv("DUMP1090_PORT", "30003"))
BATCH_INTERVAL = int(os.getenv("BATCH_INTERVAL", "5"))
BATCH_SIZE = int(os.getenv("BATCH_SIZE", "50"))

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("adsb_reader")


# ---------------------------------------------------------------------------
# SBS / Basestation message parser
# ---------------------------------------------------------------------------

# SBS message format (CSV, 22 fields):
# MSG,<transmission_type>,<session_id>,<aircraft_id>,<icao>,<flight_id>,
# <date_gen>,<time_gen>,<date_log>,<time_log>,<callsign>,<altitude>,
# <speed>,<heading>,<lat>,<lon>,<vrate>,<squawk>,<alert>,<emergency>,
# <spi>,<on_ground>


def _safe_float(val: str) -> Optional[float]:
    try:
        return float(val) if val.strip() else None
    except ValueError:
        return None


def _safe_int(val: str) -> Optional[int]:
    try:
        return int(val) if val.strip() else None
    except ValueError:
        return None


def parse_sbs_line(line: str) -> Optional[dict]:
    """Parse one SBS/Basestation CSV line into a message dict.

    Returns None if the line is not a valid MSG record or has no ICAO address.
    """
    parts = line.strip().split(",")
    if len(parts) < 22:
        return None
    if parts[0] != "MSG":
        return None

    icao = parts[4].strip()
    if not icao:
        return None

    # Build timestamp from generated date/time if available.
    # dump1090 emits timestamps in the local timezone of the host machine,
    # so we use astimezone(timezone.utc) to convert to UTC.
    # Truncated to second precision — enables deduplication across multiple
    # receiving stations via the UNIQUE(icao, timestamp) constraint.
    ts = datetime.now(timezone.utc).replace(microsecond=0)
    date_str = parts[6].strip()
    time_str = parts[7].strip()
    if date_str and time_str:
        try:
            local_dt = datetime.strptime(
                f"{date_str} {time_str}", "%Y/%m/%d %H:%M:%S.%f"
            )
            # Interpret as local time, convert to UTC, truncate to second
            ts = local_dt.astimezone(timezone.utc).replace(microsecond=0)
        except ValueError:
            pass  # keep the default "now"
    timestamp = ts.isoformat()

    return {
        "icao": icao,
        "callsign": parts[10].strip() or None,
        "altitude": _safe_int(parts[11]),
        "lat": _safe_float(parts[14]),
        "lon": _safe_float(parts[15]),
        "speed": _safe_float(parts[12]),
        "heading": _safe_float(parts[13]),
        "vrate": _safe_int(parts[16]),
        "squawk": parts[17].strip() or None,
        "timestamp": timestamp,
    }


# ---------------------------------------------------------------------------
# Upload
# ---------------------------------------------------------------------------

MAX_RETRIES = 5
BASE_DELAY = 1.0  # seconds


def upload_batch(messages: list[dict], dry_run: bool = False) -> bool:
    """Send a batch of messages to the Cloudflare Worker.

    Returns True on success, False on failure.
    """
    if not messages:
        return True

    if dry_run:
        log.info(
            "DRY-RUN — batch of %d messages:\n%s",
            len(messages),
            json.dumps(messages, indent=2, ensure_ascii=False),
        )
        return True

    payload = {"messages": messages}
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {API_KEY}",
    }

    for attempt in range(1, MAX_RETRIES + 1):
        try:
            resp = requests.post(WORKER_URL, json=payload, headers=headers, timeout=15)
            if resp.status_code == 200:
                data = resp.json()
                log.info(
                    "Uploaded %d messages (inserted: %s)",
                    len(messages),
                    data.get("inserted", "?"),
                )
                return True
            else:
                log.warning(
                    "Upload failed (HTTP %d): %s — attempt %d/%d",
                    resp.status_code,
                    resp.text[:200],
                    attempt,
                    MAX_RETRIES,
                )
        except requests.RequestException as exc:
            log.warning(
                "Upload error: %s — attempt %d/%d", exc, attempt, MAX_RETRIES
            )

        delay = BASE_DELAY * (2 ** (attempt - 1)) + random.uniform(0, 0.5)
        time.sleep(delay)

    log.error("Failed to upload batch after %d attempts — dropping %d messages", MAX_RETRIES, len(messages))
    return False


# ---------------------------------------------------------------------------
# dump1090 TCP reader
# ---------------------------------------------------------------------------

def read_dump1090(host: str, port: int, dry_run: bool = False):
    """Connect to dump1090 SBS output and process messages in batches."""
    batch: list[dict] = []
    last_flush = time.monotonic()
    reconnect_attempts = 0

    while True:
        try:
            log.info("Connecting to dump1090 at %s:%d…", host, port)
            with socket.create_connection((host, port), timeout=30) as sock:
                sock.settimeout(BATCH_INTERVAL + 2)
                buf = ""
                log.info("Connected to dump1090")

                while True:
                    try:
                        data = sock.recv(4096)
                    except socket.timeout:
                        # No data within timeout — flush whatever we have
                        if batch:
                            upload_batch(batch, dry_run=dry_run)
                            batch.clear()
                            last_flush = time.monotonic()
                        continue

                    if not data:
                        log.warning("dump1090 connection closed")
                        break

                    buf += data.decode("ascii", errors="replace")
                    while "\n" in buf:
                        line, buf = buf.split("\n", 1)
                        msg = parse_sbs_line(line)
                        if msg:
                            batch.append(msg)

                    # Flush batch by size or time
                    now = time.monotonic()
                    if len(batch) >= BATCH_SIZE or (
                        batch and now - last_flush >= BATCH_INTERVAL
                    ):
                        upload_batch(batch, dry_run=dry_run)
                        batch.clear()
                        last_flush = now

        except (ConnectionRefusedError, OSError) as exc:
            reconnect_delay = min(BASE_DELAY * (2 ** reconnect_attempts) + random.uniform(0, 1), 60)
            reconnect_attempts += 1
            log.warning(
                "Connection to dump1090 failed: %s — retrying in %.0fs",
                exc, reconnect_delay,
            )
            time.sleep(reconnect_delay)
            continue
        except KeyboardInterrupt:
            log.info("Interrupted — flushing remaining %d messages", len(batch))
            if batch:
                upload_batch(batch, dry_run=dry_run)
                batch.clear()
            break

        # Reset backoff on successful connection
        reconnect_attempts = 0


# ---------------------------------------------------------------------------
# Simulation mode
# ---------------------------------------------------------------------------

# Realistic Brazilian airlines and airports for simulation
BRAZILIAN_AIRLINES = [
    ("GLO", "GOL"),       # GOL Linhas Aéreas
    ("TAM", "LATAM"),     # LATAM Brasil
    ("AZU", "AZUL"),      # Azul Linhas Aéreas
    ("VBR", "VOEPASS"),   # VOEPASS
    ("PTB", "MAP"),       # MAP Linhas Aéreas
]

# Brazilian cities / airports — approximate coordinates
BRAZILIAN_AIRPORTS = [
    ("SBGR", -23.4356, -46.4731),   # Guarulhos / São Paulo
    ("SBBR", -15.8711, -47.9186),   # Brasília
    ("SBGL", -22.8100, -43.2506),   # Galeão / Rio de Janeiro
    ("SBCF", -19.6244, -43.9719),   # Confins / Belo Horizonte
    ("SBSV", -12.9086, -38.3225),   # Salvador
    ("SBRF", -8.1264, -34.9236),    # Recife
    ("SBPA", -29.9944, -51.1714),   # Porto Alegre
    ("SBCT", -25.5285, -49.1758),   # Curitiba
    ("SBEG", -3.0386, -60.0497),    # Manaus
    ("SBBE", -1.3792, -48.4764),    # Belém
    ("SBFL", -27.6703, -48.5525),   # Florianópolis
    ("SBFZ", -3.7763, -38.5326),    # Fortaleza
]


def generate_simulated_aircraft(n: int = 8) -> list[dict]:
    """Generate N simulated aircraft with random positions over Brazil."""
    aircraft = []
    for i in range(n):
        airline_code, airline_name = random.choice(BRAZILIAN_AIRLINES)
        flight_num = random.randint(1000, 9999)
        origin = random.choice(BRAZILIAN_AIRPORTS)
        dest = random.choice([a for a in BRAZILIAN_AIRPORTS if a[0] != origin[0]])

        # Random position between origin and destination
        t = random.random()
        lat = origin[1] + t * (dest[1] - origin[1]) + random.gauss(0, 0.5)
        lon = origin[2] + t * (dest[2] - origin[2]) + random.gauss(0, 0.5)

        aircraft.append({
            "icao": f"{random.randint(0xE40000, 0xE7FFFF):06X}",  # Brazilian ICAO range
            "callsign": f"{airline_code}{flight_num}",
            "altitude": random.randint(10000, 41000),
            "lat": round(lat, 4),
            "lon": round(lon, 4),
            "speed": round(random.uniform(250, 530), 1),
            "heading": round(random.uniform(0, 360), 1),
            "vrate": random.choice([0, 0, 0, random.randint(-2000, 2000)]),
            "squawk": f"{random.randint(1000, 7777):04d}",
            "timestamp": datetime.now(timezone.utc).isoformat(),
        })
    return aircraft


def run_simulation(dry_run: bool = False):
    """Generate synthetic ADS-B data for testing without hardware."""
    log.info("Simulation mode — generating synthetic ADS-B data every %ds", BATCH_INTERVAL)
    try:
        while True:
            n_aircraft = random.randint(3, 12)
            messages = generate_simulated_aircraft(n_aircraft)
            log.info("Generated %d simulated aircraft", len(messages))
            upload_batch(messages, dry_run=dry_run)
            time.sleep(BATCH_INTERVAL)
    except KeyboardInterrupt:
        log.info("Simulation stopped")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser(
        description="Igapó XYZ — ADS-B reader for RTL-SDR + Cloudflare Workers",
    )
    parser.add_argument(
        "--simulate",
        action="store_true",
        help="Generate synthetic ADS-B data instead of connecting to dump1090",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print messages to stdout instead of uploading to the Worker",
    )
    parser.add_argument(
        "--host",
        default=DUMP1090_HOST,
        help=f"dump1090 host (default: {DUMP1090_HOST})",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DUMP1090_PORT,
        help=f"dump1090 SBS port (default: {DUMP1090_PORT})",
    )
    args = parser.parse_args()

    log.info("Igapó XYZ — ADS-B Reader")
    log.info("Worker URL: %s", WORKER_URL)
    log.info("Batch: %d messages or %ds interval", BATCH_SIZE, BATCH_INTERVAL)

    if args.simulate:
        run_simulation(dry_run=args.dry_run)
    else:
        read_dump1090(args.host, args.port, dry_run=args.dry_run)


if __name__ == "__main__":
    main()
