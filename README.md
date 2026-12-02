# Raincell Radar

Live, full-resolution NWS NEXRAD radar for your location. Each scan is decoded in the browser from NOAA's public Level III data
(N0B super-resolution reflectivity: 0.25 km gates × 0.5° beams; N0G super-resolution velocity).

- Picks the radar nearest you, or choose any station
- Loops the last 30 min / 1 h / 2 h of scans, refreshes as new scans arrive
- Tells you what's falling at your spot, or how far away the nearest rain is and whether it's moving closer
- Tap anywhere for the exact value

Build: `npm install && ./build.sh` → `dist/`. Data: NOAA NEXRAD on AWS Open Data (`unidata-nexrad-level3`). Map: © OpenStreetMap, © CARTO.
