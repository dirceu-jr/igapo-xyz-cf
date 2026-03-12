# Igapó XYZ

A project to create an brazilian ADS-B monitoring system using RTL-SDR, Raspberry 3 B+, Cloudflare and Python.

# Aircraft data

- https://www.mictronics.de/aircraft-database/export.php

# TODO

- [x] Read ADS-B data in Python script;
- [x] Upload data to Cloudflare and store in a database;
- [x] Read data from Cloudflare and use it in a map;
- [x] Change the direction of the aircraft on the map;
- [x] Better airplane icon;
- [x] Airport list;
- [x] Lat/lng history when selected;
- [x] When airplane goes away the trace should fade out;
- [x] More colors on the airplane trace;
- [x] May hide if without messages after 1 minute;
- [x] Configure Raspberry 3 B+ to run the Python script;
- [x] Quite mode or better log configuration in Pi;
- [x] Post tabnews;
- [x] Known when airplane started another trip (not display full history);
- [x] Animation with flights history;
- [x] May just store messages with lat/lgn;
- [x] Software guide (for MLemos);
- [x] Review timestamp/received_at
- [x] Refactor adsb_messages table to use only lat/lgn;
- [ ] Public API / Map for airplanes history (by ICAO);
    - [ ] If airline will use the API, what data they need, how;
    - [ ] If airspace operators will use the API, what data they need, how;
- [ ] Mind multiple receivers in the same area and aircraft_latest;
- [ ] JSON/gRPC;
- [ ] Flight plan (API - https://sas.anac.gov.br/sas/siros_api/voos?dataReferencia=21022026);
- [ ] ClickHouse;
