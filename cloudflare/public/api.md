GET /api/adsb/latest — latest position of aircrafts with position updated in last N seconds

    seconds - default: 60, max: 3600
    limit - default: 500, max: 2000

GET /api/adsb/history — history per aircraft

    icao — aircraft icao
    minutes — how many minutes to look back (default: 60, max: 1440)

GET /api/adsb/export — download last 24h of messages as CSV
