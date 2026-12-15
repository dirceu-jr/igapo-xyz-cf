#!/usr/bin/env python3
"""
Igapó XYZ — ADS-B Reader

Connects to dump1090's SBS/Basestation TCP output, parses aircraft messages,
batches them, and uploads to a Cloudflare Worker endpoint.

Usage:
    python adsb_reader.py                   # Normal mode (needs dump1090)
    python adsb_reader.py --dry-run         # Print instead of uploading
"""

import argparse
import json
import logging
import os
import random
import signal
import socket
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

    msg = {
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

    if not any(msg[field] is not None for field in TELEMETRY_FIELDS):
        return None

    return msg


TELEMETRY_FIELDS = (
    "callsign",
    "altitude",
    "lat",
    "lon",
    "speed",
    "heading",
    "vrate",
    "squawk",
)


def _merge_fields(target: dict, source: dict, overwrite: bool) -> None:
    """Copy non-None telemetry fields from source into target."""
    for field in TELEMETRY_FIELDS:
        val = source[field]
        if val is not None and (overwrite or target[field] is None):
            target[field] = val


def coalesce_messages(messages: list[dict]) -> list[dict]:
    """Merge fragmented SBS messages within a batch to minimize D1 writes.

    1. Combines multiple MSG types for the same (icao, timestamp) second.
    2. Folds position-less updates (callsign, speed, squawk, etc.) for an ICAO
       into its next position message in the batch, or into a single summary
       message if no later position arrives.
    """
    if len(messages) <= 1:
        return list(messages)

    by_second: dict[tuple[str, str], dict] = {}
    for msg in messages:
        key = (msg["icao"], msg["timestamp"])
        existing = by_second.get(key)
        if existing is None:
            by_second[key] = dict(msg)
        else:
            _merge_fields(existing, msg, overwrite=True)

    result: list[dict] = []
    pending_non_pos: dict[str, dict] = {}

    for msg in by_second.values():
        icao = msg["icao"]
        has_pos = msg["lat"] is not None and msg["lon"] is not None

        if has_pos:
            pending = pending_non_pos.pop(icao, None)
            if pending is not None:
                _merge_fields(msg, pending, overwrite=False)
            result.append(msg)
        else:
            pending = pending_non_pos.get(icao)
            if pending is None:
                pending_non_pos[icao] = msg
            else:
                _merge_fields(pending, msg, overwrite=True)
                pending["timestamp"] = msg["timestamp"]

    result.extend(pending_non_pos.values())
    return result


# ---------------------------------------------------------------------------
# Upload
# ---------------------------------------------------------------------------

MAX_RETRIES = 5
BASE_DELAY = 1.0  # seconds
MAX_RETRY_DELAY = 60.0  # seconds


class _ShutdownRequested(BaseException):
    """Raised on SIGTERM to unwind the reader loop and flush cleanly."""


def _parse_retry_after(header_value: Optional[str]) -> Optional[float]:
    """Parse a numeric Retry-After header value in seconds, capped safely."""
    if not header_value:
        return None
    try:
        seconds = float(header_value.strip())
    except ValueError:
        return None
    if seconds <= 0:
        return None
    return min(seconds, MAX_RETRY_DELAY)


def validate_config(dry_run: bool) -> None:
    """Validate runtime configuration before connecting to dump1090."""
    if BATCH_SIZE < 1:
        raise ValueError(f"BATCH_SIZE must be >= 1 (got {BATCH_SIZE})")
    if BATCH_INTERVAL < 1:
        raise ValueError(f"BATCH_INTERVAL must be >= 1 (got {BATCH_INTERVAL})")
    if not dry_run:
        if not WORKER_URL.startswith(("http://", "https://")):
            raise ValueError(f"WORKER_URL must start with http:// or https:// (got {WORKER_URL!r})")
        if not API_KEY or API_KEY == "change-me":
            raise ValueError(
                "API_KEY is not configured (set API_KEY in .env or environment, or use --dry-run)"
            )


def create_http_session() -> requests.Session:
    """Create a persistent HTTP session with keep-alive and auth headers."""
    session = requests.Session()
    session.headers.update(
        {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {API_KEY}",
        }
    )
    return session


def upload_batch(
    messages: list[dict],
    dry_run: bool = False,
    session: Optional[requests.Session] = None,
) -> bool:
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

    owns_session = session is None
    if owns_session:
        session = create_http_session()

    payload = {"messages": messages}

    try:
        for attempt in range(1, MAX_RETRIES + 1):
            retry_after: Optional[float] = None
            try:
                resp = session.post(WORKER_URL, json=payload, timeout=15)
                if resp.status_code == 200:
                    data = resp.json()
                    log.info(
                        "Uploaded %d messages (inserted: %s)",
                        len(messages),
                        data.get("inserted", "?"),
                    )
                    return True

                if 400 <= resp.status_code < 500 and resp.status_code != 429:
                    log.error(
                        "Upload rejected (HTTP %d): %s — not retrying, dropping %d messages",
                        resp.status_code,
                        resp.text[:200],
                        len(messages),
                    )
                    return False

                if resp.status_code == 429:
                    retry_after = _parse_retry_after(resp.headers.get("Retry-After"))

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

            if attempt < MAX_RETRIES:
                delay = (
                    retry_after
                    if retry_after is not None
                    else min(BASE_DELAY * (2 ** (attempt - 1)) + random.uniform(0, 0.5), MAX_RETRY_DELAY)
                )
                time.sleep(delay)

        log.error("Failed to upload batch after %d attempts — dropping %d messages", MAX_RETRIES, len(messages))
        return False
    finally:
        if owns_session:
            session.close()


# ---------------------------------------------------------------------------
# dump1090 TCP reader
# ---------------------------------------------------------------------------

def read_dump1090(host: str, port: int, dry_run: bool = False):
    """Connect to dump1090 SBS output and process messages in batches."""
    batch: list[dict] = []
    last_flush = time.monotonic()
    reconnect_attempts = 0
    session = None if dry_run else create_http_session()

    try:
        while True:
            try:
                log.info("Connecting to dump1090 at %s:%d…", host, port)
                with socket.create_connection((host, port), timeout=30) as sock:
                    sock.settimeout(BATCH_INTERVAL + 2)
                    buf = ""
                    reconnect_attempts = 0
                    log.info("Connected to dump1090")

                    while True:
                        try:
                            data = sock.recv(4096)
                        except socket.timeout:
                            # No data within timeout — flush whatever we have
                            if batch:
                                upload_batch(coalesce_messages(batch), dry_run=dry_run, session=session)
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

                        # Coalesce before checking size threshold so fragmented SBS
                        # lines for the same aircraft don't trigger premature flushes.
                        if len(batch) >= BATCH_SIZE:
                            batch = coalesce_messages(batch)

                        # Flush batch by size or time
                        now = time.monotonic()
                        if len(batch) >= BATCH_SIZE or (
                            batch and now - last_flush >= BATCH_INTERVAL
                        ):
                            upload_batch(coalesce_messages(batch), dry_run=dry_run, session=session)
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
            except (KeyboardInterrupt, _ShutdownRequested):
                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                log.info("Shutting down — flushing remaining %d messages", len(batch))
                if batch:
                    upload_batch(coalesce_messages(batch), dry_run=dry_run, session=session)
                    batch.clear()
                break
    finally:
        if session is not None:
            session.close()


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser(
        description="Igapó XYZ — ADS-B reader for RTL-SDR + Cloudflare Workers",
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

    try:
        validate_config(dry_run=args.dry_run)
    except ValueError as exc:
        log.error("Configuration error: %s", exc)
        raise SystemExit(1)

    def _handle_sigterm(signum, _frame):
        log.info("Received %s — requesting graceful shutdown", signal.Signals(signum).name)
        raise _ShutdownRequested()

    signal.signal(signal.SIGTERM, _handle_sigterm)

    log.info("Igapó XYZ — ADS-B Reader")
    log.info("Worker URL: %s", WORKER_URL)
    log.info("Batch: %d messages or %ds interval", BATCH_SIZE, BATCH_INTERVAL)

    read_dump1090(args.host, args.port, dry_run=args.dry_run)


if __name__ == "__main__":
    main()
