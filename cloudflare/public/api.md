GET /api/adsb/latest — latest position of aircrafts with position updated in last N seconds

    seconds - default: 60, max: 3600;
    limit - default: 500, max: 2000;

GET /api/adsb/history — history per aircraft

    icao — aircraft icao;
    minutes — how many minutes to look back (default: 60);
    gap_minutes — if there's a gap over this value, only return the latest segment (default: 0);

GET /api/adsb/export — download last 24h of messages as CSV

--

Support / Feedback: contact@igapo.tech
