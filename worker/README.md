# Bin lookup service (one-time setup, free)

The dashboard cannot read the council website directly (browsers block it), so a tiny
free service does it. It only knows two things: the addresses at a postcode, and the
collection dates for one address. It stores nothing.

Currently supports **North Tyneside Council** only. Other councils use the manual schedule in settings.

## Set up (about 5 minutes, Cloudflare free plan)
1. Make a free account at cloudflare.com and open **Workers & Pages**.
2. **Create** > **Create Worker**, name it `home-bins`, **Deploy**, then **Edit code**.
3. Delete the sample code, paste in all of `bins-worker.js`, and **Deploy**.
4. Copy the address it gives you (like `https://home-bins.yourname.workers.dev`).
5. Put that address in `BINS_API` in `index.html` (or send it to Claude to add).
6. Open `…/addresses?postcode=NE28 9UE` in a browser. You should see a list of addresses.

Optional: in the Worker settings add a variable `ALLOW_ORIGIN` set to `https://YOURNAME.github.io` so only your dashboard can use it.

## Thermostat (Smart Life / Tuya), optional
In the Worker: Settings > Variables and Secrets, add:
- `TUYA_ID` (text): Access ID from iot.tuya.com
- `TUYA_SECRET` (Secret): Access Secret
- `TUYA_DEVICE` (text): the thermostat's device ID
Optional `TUYA_HOST` (default `https://openapi.tuyaeu.com`, Western Europe; use https://openapi.tuyaeu.com for Central Europe).
Then open `/thermo` on the Worker address to see the live readings.

## Weather warnings

`/alerts?region=NE` returns active Met Office warnings (yellow, amber, red) for a region as JSON. `/alerts?region=NE&raw=1` shows the raw feed, useful if the format ever changes. After updating the Worker, open `/alerts` on your Worker address to check it responds.
