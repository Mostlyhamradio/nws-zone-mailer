# NWS Zone Mailer (nationwide)

`dist/zone-mailer.html` is one self-contained, offline HTML file. You click NWS public forecast zones and coastal marine zones anywhere in the US and its territories, and it writes the plain-text emails to send to `NWS.FTPMail.OPS@noaa.gov` over Winlink. FTPmail replies with the forecast files from `tgftp.nws.noaa.gov`.

- **No network:** the map, CSS, JS and data are all inline, and a Content-Security-Policy blocks every fetch. It works from `file://` on desktop and phone.
- **Size:** about 1.3 MB.
- **Coverage:** CONUS, plus insets for Alaska, Hawaii, Puerto Rico and USVI, Guam and the Northern Marianas, and American Samoa.

## Use

1. Open `dist/zone-mailer.html` in any browser, offline.
2. Pick what you want:
   - **Map:** click or tap a zone. Drag to pan; pinch, scroll or use **+** to zoom. Zone codes appear as you zoom in.
   - **Search:** type a 5-digit ZIP code, zone code, zone name, office code or city (`33301`, `FLZ072`, `Broward`, `Seattle`, `LOT`). A ZIP jumps the map to its zone. If the ZIP area is large or near a border, neighbouring zones it may also cover are listed too.
   - **Jump to state / Office:** zoom to an area. The office picker also lists that office's discussion, hazardous weather outlook, zone forecast product and marine products. Clicking a zone switches it to that zone's office.
   - **Tropical (NHC):** choose a basin (Atlantic, Eastern Pacific, Central Pacific), then the outlook, discussion and summary, and a storm slot.
   - **Offshore and high seas:** all current offshore products, titled from the product text.
3. Each server directory gets its own email card. Paste each into a new Winlink Express message: To, Subject, and the body exactly as shown. Your selection is remembered in that browser.

## What gets requested

| You click | File requested | How it was verified |
|---|---|---|
| Land zone, e.g. FLZ072 | `data/forecasts/zone/fl/flz072.txt` | Listed in the directory **and** updated within 30 days of the build |
| Land zone without a current file | the office zone forecast product (ZFP) whose UGC headers list that zone | Product downloaded at build; zone code found in its headers |
| Marine zone, e.g. AMZ671 | that zone's own file, e.g. `data/forecasts/marine/coastal/am/amz671.txt` (`coastal`, `near_shore` or `great_lakes`) | Listed in the directory **and** updated within 30 days of the build |
| Marine zone without a current file | the office coastal waters (CWF), nearshore (NSH) or open lakes (GLF) product that lists that zone | Every current CWF/NSH/GLF downloaded at build, and its UGC lines parsed (ranges like `LMZ740>742` included) |

A marine zone file holds just that zone's forecast segment, so it is small over Winlink. Several marine zones in the same directory share one email, with a subject like `amz651 amz671`. The whole-area office product, which covers all of that office's zones plus a synopsis, is in the office picker. The info line for each marine zone names it. In this build every marine zone that has a forecast also has its own current file.

## Hosted copy

Published free on GitHub Pages: https://mostlyhamradio.github.io/nws-zone-mailer/

- To use it offline, open the page while you have internet and save it (Ctrl+S, or Share → Download on a phone). The saved file works with no connection.
- `.github/workflows/pages.yml` rebuilds the page from live NWS and Census data every Monday (09:17 UTC), on every push to `main`, and on demand (Actions tab → *Build and publish* → *Run workflow*). It runs all tests first. If anything fails, nothing is published and the last good page stays up.
- Each weekly run commits the refreshed `build-report.md`, which keeps the schedule active. GitHub pauses scheduled workflows in repositories with no activity for 60 days. If that ever happens, re-enable the workflow in the Actions tab.
- The live build report is at `/build-report.txt` on the site.

## Rebuild

Requires Python 3.10+ and Node 18+.

```
pip install -r build/requirements.txt
python -P build/build.py          # ~1-2 min: shapefiles, Census ZIP file, ~70 listings, ~250 product downloads
npm install && npx playwright install chromium
npm test                          # email generator + built-catalog checks
npm run test:render               # headless desktop/phone render; screenshots in tests/screenshots/
```

**Offline or blocked weather.gov:** `python -P build/build.py --offline` reuses `build/cache/`, which holds the zips, saved listings and saved products. If nothing is cached, the script prints the exact zip URLs to download into `build/cache/`.

## Data used in this build

| Data | File | Valid date |
|---|---|---|
| Public forecast zones | `z_16ap26.zip` | 16 April 2026 |
| Coastal marine zones | `mz16ap26.zip` | 16 April 2026 |
| County warning areas (office names/stations) | `w_16ap26.zip` | 16 April 2026 |
| ZIP code locations (US Census ZCTA Gazetteer) | `2026_Gaz_zcta_national.zip` | 2026 edition |

`build-report.md` has the summary counts, every product offered with its server time, and everything not offered and why.

Results from this build:
- **Land zones:** 4,039 on the map. 4,031 have a current zone file.
- **Marine zones:** 561 on the map. 553 have their own current zone file.
- **Products:** 450 offered.
- **ZIP codes:** 33,791 Census ZIP areas. 33,759 fall inside a zone. 31 (point in water) use the nearest zone within about 11 km. 1 is outside the map.

**Not offered**
- **Guam (GUZ001) and the Northern Marianas (MPZ001–007), land and marine (PMZ151–154).** The Guam zone file dates from 2019, and no current Guam zone-forecast or Marianas coastal-waters file exists on the server.
- **LCZ422/423** (St. Clair and Detroit rivers) and **PZZ410/415** (Humboldt Bay and its bar). There is no current zone file for them, and no current marine product lists them.
- **`fznt31.knhc.off.n20.txt`.** This file is not on the server.
- **Miami Hazardous Weather Outlook `flus42.kmfl.hwo.mfl.txt`.** The server copy is from April 2025, so it is treated as retired. Only about 40 offices currently have a fresh HWO file on the server.
- **Empty NHC storm slots** (`storm_6` to `storm_9` in each basin).

**Left off the map:** Palau, the Marshall Islands and the FSM (PWZ/MHZ/FMZ). They are outside the insets and have no zone files on the server. The Guam office's Micronesia coastal-waters products are still offered under its office products.

## Assumptions

- **Freshness.** A file not modified within 30 days of the build is treated as retired. The server keeps many dead files: land zone files from 2008–2019, the old per-zone marine files under `data/forecasts/zone/am` etc. from 2008–09 (the current ones are under `data/forecasts/marine/`), and old HWOs. NHC storm slots are exempt and show the last advisory date instead.
- **No guessed file names.** Office products are matched by file-name pattern (`.afd.`, `.hwo.`, `.zfp.`, `.cwf.`, `.nsh.`, `.glf.`, `.off.`) in the live listings. Each is assigned to an office by its 4-letter station ID from the CWA shapefile (KMFL, PAFC, TJSJ...).
- **Footer notice.** The wording drops "Miami" ("most NWS warning products are polygon-based") because the tool is national now.
- **Subjects** are short and made up by the tool: `z72`, `z71 z72 z172`, or the last directory name (`fz`, `weather`, `storm2`). FTPmail ignores the subject.
- **Email order and line endings.** Emails come in the order you first selected something from each directory. Files are de-duplicated. The body uses LF line endings with no trailing newline.
- **Map geometry.**
  - Each region has its own projection: Albers for CONUS and Alaska, equirectangular for the small insets.
  - Zone borders are stored once, as a shared topology, so neighboring zones never show slivers.
  - Each border is simplified with a tolerance of 2% of the square root of the smallest adjacent zone's area, clamped to 120 m–2.5 km. Thin coastal and metro zones (e.g. FLZ172 Coastal Broward) keep their detail, and large rural zones are coarser.
  - Coordinates are quantized to 1/16 map unit, about 300 m in CONUS.
- **Accessibility.** Map zones are not in the tab order (4,600 stops would be unusable). The search box and checkboxes give full keyboard access.
- **ZIP codes.** The build uses the Census ZIP Code Tabulation Areas (ZCTAs) and their interior points, from https://www2.census.gov/geo/docs/maps-data/data/gazetteer/. Each ZIP is assigned to the land zone containing its interior point. Other zones within half the ZIP area's equivalent-square width are listed as "parts of it may be in" (at most 4).
- No personal information is in the output.

## Known limits

- **Size:** 1.3 MB, over the original 600 KB target for the Miami-only version. Most of it is geometry (about 650 KB), zone names, and the ZIP index (about 135 KB). Coarser shapes would make thin coastal zones unrecognizable.
- **ZIP codes:** Census ZCTAs are close to, but not the same as, Postal Service ZIP codes. PO-box-only and single-business ZIPs (e.g. 12345) are not included; the page says so and suggests a nearby ZIP or place name. A ZIP is matched by one interior point, so a large rural ZIP may straddle zones; check the neighbours listed.
- **Rebuild needed:** the page reflects the server at build time. Rebuild after NWS zone changes; see the "Valid date" column at https://www.weather.gov/gis/PublicZones.
- **Old timestamps:** server times shown are from the build. Always check the issue time inside each product.
- **Warnings:** most NWS warnings are polygon-based, not zone-based. This is a forecast tool and should not be relied on for warnings.
- **Clipboard:** Chrome and Edge allow copying from `file://`. If a mobile browser blocks it, the toast says so; select the text by hand.

## Layout

```
src/mailer.js      pure email generator (UMD: browser global ZoneMailer, or require()); unchanged from the Miami build
src/app.js         UI: decodes geometry, map, search, office/NHC panels
src/template.html  page shell; build inlines style.css, mailer.js, data, app.js
src/style.css
build/build.py     download, projection, topology + simplification, verification, HTML generation
build/cache/       downloaded zips, listings and products (not committed)
dist/zone-mailer.html
build-report.md    verification report from the last build
tests/             node unit tests, Playwright render test, screenshots
STAGE2.md          plan for a Winlink Express HTML form
```
