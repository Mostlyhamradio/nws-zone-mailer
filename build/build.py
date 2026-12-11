#!/usr/bin/env python3
"""
Build dist/zone-mailer.html: an offline, single-file clickable map of every NWS
public forecast zone and coastal marine zone that writes FTPmail request emails.

Steps
  1. Find the current zone / marine / CWA shapefile zips on weather.gov/gis
     (newest whose valid date has arrived), download them, check MD5.
  2. Project each region (CONUS + insets for AK, HI, PR/VI, Guam/CNMI, Am. Samoa),
     build a shared-border topology, simplify each border once (tolerance scaled to
     the smallest zone touching it), quantize, and encode compactly.
  3. Verify against tgftp.nws.noaa.gov:
       - land zones: data/forecasts/zone/<st>/<st>z<nnn>.txt exists and is fresh,
         else fall back to the office ZFP whose UGC headers list the zone;
       - marine zones: per-zone file data/forecasts/marine/<type>/<xx>/<ugc>.txt if listed
         and fresh; office CWF/NSH/GLF products in data/raw/fz are mapped to zones by
         parsing their UGC lines (no guessed filenames) and offered as the whole-area option;
       - office AFD/HWO/ZFP, offshore, high seas, NHC products from live listings.
     Write build-report.md. Anything not verified is not offered.
  4. Inline src/* + data into dist/zone-mailer.html.

Usage
  pip install -r build/requirements.txt
  python -P build/build.py            # online build
  python -P build/build.py --offline  # reuse build/cache (zips, listings, products)
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import hashlib
import html
import io
import json
import math
import re
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

import numpy as np
import shapefile  # pyshp
import shapely
import shapely.affinity
import topojson as tp
from shapely.geometry import shape, mapping, LineString
from shapely.ops import polylabel

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / 'build' / 'cache'
SRC = ROOT / 'src'
DIST = ROOT / 'dist'
REPORT = ROOT / 'build-report.md'

GIS = {  # kind: (page, zip regex, download dir)
    'zones':  ('https://www.weather.gov/gis/PublicZones', r'z_\w+\.zip', 'https://www.weather.gov/source/gis/Shapefiles/WSOM/'),
    'marine': ('https://www.weather.gov/gis/MarineZones', r'mz\w+\.zip', 'https://www.weather.gov/source/gis/Shapefiles/WSOM/'),
    'cwa':    ('https://www.weather.gov/gis/CWABounds',   r'w_\w+\.zip', 'https://www.weather.gov/source/gis/Shapefiles/WSOM/'),
}
TGFTP = 'https://tgftp.nws.noaa.gov/'
UA = 'nws-zone-mailer-build/2.0 (offline map builder)'
FRESH_DAYS = 30            # a file not updated in this many days is treated as retired
NOW = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)

W, H = 1000, 700           # canvas (SVG user units)
Q = 16                     # quantization steps per canvas unit
TOL_K = 0.02               # border tolerance = TOL_K * sqrt(area of smallest adjacent zone)
TOL_MIN, TOL_MAX = 120.0, 2500.0   # metres

# Regions: projection, lon/lat filter box, canvas box.
REGIONS = {
    'conus': dict(proj='albers', lon0=-96, lat0=37.5, p1=29.5, p2=45.5, ll=(-128, 22, -64, 50), box=(120, 5, 995, 545), label=None),
    'ak': dict(proj='albers', lon0=-154, lat0=50, p1=55, p2=65, ll=(-190, 50, -129, 72), box=(5, 555, 300, 695), label='Alaska', wrap=True),
    'hi': dict(proj='eq', lon0=-157.5, lat0=20.5, ll=(-162.5, 17, -153, 24), box=(310, 590, 480, 695), label='Hawaii'),
    'gu': dict(proj='eq', lon0=145.5, lat0=16.5, ll=(144, 12.5, 147, 21), box=(490, 580, 570, 695), label='Guam & N. Marianas'),
    'as': dict(proj='eq', lon0=-170, lat0=-14, ll=(-172, -15.5, -168, -10.5), box=(580, 610, 650, 695), label='American Samoa'),
    'pr': dict(proj='eq', lon0=-66, lat0=18, ll=(-68.5, 16.8, -63.8, 19.6), box=(880, 590, 995, 695), label='Puerto Rico & USVI'),
}
LAND_REGION = {'AK': 'ak', 'HI': 'hi', 'GU': 'gu', 'MP': 'gu', 'AS': 'as', 'PR': 'pr', 'VI': 'pr'}
MARINE_REGION = {'AFC': 'ak', 'AFG': 'ak', 'AJK': 'ak', 'HFO': 'hi', 'GUM': 'gu', 'STU': 'as', 'PPG': 'as', 'SJU': 'pr'}


# ================================================================ helpers
def fetch(url, binary=False, timeout=90, tries=3):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                data = r.read()
            return data if binary else data.decode('utf-8', 'replace')
        except urllib.error.HTTPError:
            raise                      # 403/404 are answers, not glitches
        except Exception:
            if attempt == tries - 1:
                raise


def page_text(raw):
    t = re.sub(r'<script.*?</script>', ' ', raw, flags=re.S)
    t = re.sub(r'<[^>]+>', ' ', t)
    return re.sub(r'\s+', ' ', html.unescape(t))


def parse_mod(s):
    try:
        return dt.datetime.strptime(s, '%d-%b-%Y %H:%M')
    except (ValueError, TypeError):
        return None


def is_fresh(mod):
    t = parse_mod(mod)
    return bool(t) and (NOW - t).days <= FRESH_DAYS


def mod_iso(mod):
    t = parse_mod(mod)
    return t.strftime('%Y-%m-%d %H:%M') if t else ''


# ================================================================ shapefiles
def find_current_zip(kind):
    url, pat, _ = GIS[kind]
    text = page_text(fetch(url))
    rows = re.findall(r'(\d{1,2} [A-Z][a-z]+ \d{4}) (' + pat + r') \d+ ([0-9a-f]{32})', text)
    if not rows:
        rows = [(d, z, '') for d, z in re.findall(r'(\d{1,2} [A-Z][a-z]+ \d{4}) (' + pat + ')', text)]
    if not rows:
        raise RuntimeError('no shapefile link found on ' + url)
    dated = [(dt.datetime.strptime(d, '%d %B %Y').date(), z, m) for d, z, m in rows]
    in_effect = [r for r in dated if r[0] <= NOW.date()] or dated
    vd, z, md5 = max(in_effect)
    return z, vd.isoformat(), md5


def get_shapefiles(offline):
    CACHE.mkdir(parents=True, exist_ok=True)
    meta_path = CACHE / 'gis-meta.json'
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}
    if not offline:
        try:
            for kind in GIS:
                z, vd, md5 = find_current_zip(kind)
                meta[kind] = {'zip': z, 'valid': vd, 'md5': md5, 'page': GIS[kind][0]}
        except Exception as e:
            print('weather.gov lookup failed (%s); using cache' % e, file=sys.stderr)
            offline = True
    for kind, (_, pat, _) in GIS.items():
        if kind not in meta:
            found = sorted(p.name for p in CACHE.glob('*.zip') if re.fullmatch(pat, p.name))
            if found:
                meta[kind] = {'zip': found[-1], 'valid': 'unknown (offline build)', 'md5': '', 'page': GIS[kind][0]}
    missing = []
    for kind in GIS:
        if kind not in meta:
            missing.append((kind, '<current zip listed on the page>'))
            continue
        p = CACHE / meta[kind]['zip']
        if not p.exists():
            if offline:
                missing.append((kind, meta[kind]['zip']))
                continue
            print('downloading', meta[kind]['zip'])
            p.write_bytes(fetch(GIS[kind][2] + meta[kind]['zip'], binary=True, timeout=600))
        if meta[kind]['md5'] and hashlib.md5(p.read_bytes()).hexdigest() != meta[kind]['md5']:
            raise RuntimeError('MD5 mismatch for ' + p.name)
    if missing:
        print('\nCannot reach weather.gov and no cached copy was found.', file=sys.stderr)
        print('Download these into', CACHE, 'then run: python -P build/build.py --offline', file=sys.stderr)
        for kind, name in missing:
            print('  ', GIS[kind][2] + name, '  (listed on', GIS[kind][0] + ')', file=sys.stderr)
        sys.exit(2)
    meta_path.write_text(json.dumps(meta, indent=2))
    return meta


def read_zip(path, dbf_only=False):
    z = zipfile.ZipFile(path)
    stem = Path(path).stem
    part = lambda ext: io.BytesIO(z.read(stem + '.' + ext))
    if dbf_only:
        return shapefile.Reader(dbf=part('dbf'))
    return shapefile.Reader(shp=part('shp'), dbf=part('dbf'), shx=part('shx'))


# ================================================================ projection
def projector(reg):
    R = 6371000.0
    lon0 = reg['lon0']
    if reg['proj'] == 'albers':
        p1, p2, p0 = map(math.radians, (reg['p1'], reg['p2'], reg['lat0']))
        n = (math.sin(p1) + math.sin(p2)) / 2
        C = math.cos(p1) ** 2 + 2 * n * math.sin(p1)
        rho0 = R * math.sqrt(C - 2 * n * math.sin(p0)) / n

        def f(xy):
            lon = xy[:, 0]
            if reg.get('wrap'):
                lon = np.where(lon > 0, lon - 360, lon)
            phi = np.radians(xy[:, 1])
            th = n * np.radians(lon - lon0)
            rho = R * np.sqrt(C - 2 * n * np.sin(phi)) / n
            return np.column_stack((rho * np.sin(th), rho0 - rho * np.cos(th)))
    else:
        k = R * math.cos(math.radians(reg['lat0']))

        def f(xy):
            return np.column_stack((k * np.radians(xy[:, 0] - lon0), R * np.radians(xy[:, 1])))
    return f


def wrap_ll(reg, g):
    if reg.get('wrap'):
        return shapely.transform(g, lambda xy: np.column_stack((np.where(xy[:, 0] > 0, xy[:, 0] - 360, xy[:, 0]), xy[:, 1])))
    return g


def polys_only(g):
    g = shapely.make_valid(g)
    if g.geom_type in ('Polygon', 'MultiPolygon'):
        return g
    parts = [p for p in getattr(g, 'geoms', []) if p.geom_type in ('Polygon', 'MultiPolygon')]
    return shapely.union_all(parts) if parts else None


# ================================================================ compact encoding
ALPH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'


def enc_ints(vals):
    out = []
    for v in vals:
        z = v * 2 if v >= 0 else -v * 2 - 1   # zigzag: 0,-1,1,-2,2 -> 0,1,2,3,4
        while z >= 32:
            out.append(ALPH[32 + (z & 31)])
            z >>= 5
        out.append(ALPH[z])
    return ''.join(out)


def enc_arc(pts):
    vals = [pts[0][0], pts[0][1]]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        vals += [x1 - x0, y1 - y0]
    return enc_ints(vals)


def enc_refs(refs):
    vals, prev = [], 0
    for r in refs:
        vals.append(r - prev)
        prev = r
    return enc_ints(vals)


# ================================================================ ZIP codes
ZCTA_PAGE = 'https://www2.census.gov/geo/docs/maps-data/data/gazetteer/'


def get_zcta(offline):
    """Newest Census ZCTA Gazetteer (ZIP code tabulation areas with an interior point)."""
    d = CACHE / 'zcta'
    d.mkdir(parents=True, exist_ok=True)
    if not offline:
        try:
            years = sorted(set(re.findall(r'href="(\d{4})_Gazetteer/"', fetch(ZCTA_PAGE))))
            for y in reversed(years):
                name = '%s_Gaz_zcta_national.zip' % y
                if (d / name).exists():
                    break
                try:
                    data = fetch('%s%s_Gazetteer/%s' % (ZCTA_PAGE, y, name), binary=True, timeout=300)
                except urllib.error.HTTPError:
                    continue
                (d / name).write_bytes(data)
                break
        except Exception as e:
            print('Census lookup failed (%s); using cache' % e, file=sys.stderr)
    found = sorted(d.glob('*_Gaz_zcta_national.zip'))
    if not found:
        print('No ZIP code data: download %s<year>_Gazetteer/<year>_Gaz_zcta_national.zip into %s'
              % (ZCTA_PAGE, d), file=sys.stderr)
        return None, []
    z = zipfile.ZipFile(found[-1])
    rows = z.read(z.namelist()[0]).decode('utf-8', 'replace').splitlines()
    hdr = [h.strip() for h in rows[0].split('|')]
    out = []
    for line in rows[1:]:
        r = dict(zip(hdr, (v.strip() for v in line.split('|'))))
        out.append((r['GEOID'], float(r['INTPTLONG']), float(r['INTPTLAT']),
                    float(r['ALAND']) + float(r['AWATER'])))
    return found[-1].name[:4], out


def zip_index(land, zcta):
    """Map each ZCTA interior point to the land zone containing it (nearest within ~11 km if it
    falls in water), plus other zones within half the ZCTA's equivalent-square width ("may also be in").
    Encoded as varints: zip delta, main zone delta, extra count, extra zone offsets."""
    geoms = [f['ll'] for f in land]
    tree = shapely.STRtree(geoms)
    vals, prev_zip, prev_zone, stats = [], 0, 0, {'inside': 0, 'nearest': 0, 'none': 0, 'extra': 0}
    for zc, lon, lat, area in zcta:
        pt = shapely.Point(lon, lat)
        hit = [int(i) for i in tree.query(pt, predicate='intersects')]
        if hit:
            main = min(hit)
            stats['inside'] += 1
        else:
            near = tree.query_nearest(pt, max_distance=0.1)
            if not len(near):
                stats['none'] += 1
                continue
            main = int(near[0])
            stats['nearest'] += 1
        r = 0.5 * math.sqrt(area) / 111000.0
        reach = shapely.Point(lon, lat).buffer(1, 16)
        reach = shapely.affinity.scale(reach, r / max(math.cos(math.radians(lat)), 0.2), r, origin=(lon, lat))
        extra = sorted(set(int(i) for i in tree.query(reach, predicate='intersects')) - {main})[:4]
        stats['extra'] += bool(extra)
        vals += [int(zc) - prev_zip, main - prev_zone, len(extra)] + [e - main for e in extra]
        prev_zip, prev_zone = int(zc), main
    return enc_ints(vals), stats


# ================================================================ geometry pipeline
def load_features(meta):
    """Return {'land': [...], 'marine': [...]}, each feature with region + projected geometry (metres)."""
    out = {'land': [], 'marine': []}
    skipped = []
    projs = {k: projector(r) for k, r in REGIONS.items()}

    def place(kind, region, rec, g):
        reg = REGIONS[region]
        rec['ll'] = g   # unprojected lon/lat, used for the ZIP code lookup
        g = wrap_ll(reg, g)
        c = g.representative_point()
        x0, y0, x1, y1 = reg['ll']
        if not (x0 <= c.x <= x1 and y0 <= c.y <= y1):
            skipped.append((rec['ugc'], rec['name'], 'outside the map regions'))
            return
        gm = polys_only(shapely.transform(g, projs[region]))
        if gm is None or gm.is_empty:
            skipped.append((rec['ugc'], rec['name'], 'empty geometry'))
            return
        rec.update(region=region, geom=gm)
        out[kind].append(rec)

    r = read_zip(CACHE / meta['zones']['zip'])
    for sr in r.iterShapeRecords():
        d = sr.record.as_dict()
        rec = {'ugc': '%sZ%s' % (d['STATE'], d['ZONE']), 'name': d['NAME'].strip(), 'office': d['CWA'],
               'state': d['STATE'], 'zone': d['ZONE']}
        place('land', LAND_REGION.get(d['STATE'], 'conus'), rec, shape(sr.shape.__geo_interface__))

    r = read_zip(CACHE / meta['marine']['zip'])
    for sr in r.iterShapeRecords():
        d = sr.record.as_dict()
        rec = {'ugc': d['ID'], 'name': d['NAME'].strip(), 'office': d['WFO'], 'state': d['ID'][:2]}
        place('marine', MARINE_REGION.get(d['WFO'], 'conus'), rec, shape(sr.shape.__geo_interface__))

    # De-duplicate UGCs (some zones are split into several records): union them.
    for kind in out:
        merged = {}
        for f in out[kind]:
            if f['ugc'] in merged:
                merged[f['ugc']]['geom'] = shapely.union_all([merged[f['ugc']]['geom'], f['geom']])
                merged[f['ugc']]['ll'] = shapely.union_all([merged[f['ugc']]['ll'], f['ll']])
            else:
                merged[f['ugc']] = f
        out[kind] = sorted(merged.values(), key=lambda f: f['ugc'])
    return out, skipped


def region_transforms(feats):
    """Affine (metres -> canvas) per region, fitting all land+marine geometry into the region box."""
    tf = {}
    for region, reg in REGIONS.items():
        geoms = [f['geom'] for k in feats for f in feats[k] if f['region'] == region]
        if not geoms:
            continue
        minx, miny, maxx, maxy = shapely.total_bounds(geoms)
        bx0, by0, bx1, by1 = reg['box']
        s = min((bx1 - bx0) / (maxx - minx), (by1 - by0) / (maxy - miny))
        ox = bx0 + ((bx1 - bx0) - (maxx - minx) * s) / 2
        oy = by0 + ((by1 - by0) - (maxy - miny) * s) / 2
        tf[region] = (minx, maxy, s, ox, oy)
    return tf


def to_canvas(t, pts):
    minx, maxy, s, ox, oy = t
    return [(int(round((ox + (x - minx) * s) * Q)), int(round((oy + (maxy - y) * s) * Q))) for x, y in pts]


def encode_layer(feats, tf, kind):
    """Shared-border topology per region -> encoded arcs + per-feature ring refs."""
    arcs_out = []           # encoded strings, global index
    border_state, border_office = [], []
    for region in REGIONS:
        rf = [f for f in feats if f['region'] == region]
        if not rf:
            continue
        fc = {'type': 'FeatureCollection', 'features': [
            {'type': 'Feature', 'properties': {'i': i}, 'geometry': mapping(f['geom'])} for i, f in enumerate(rf)]}
        topo = tp.Topology(fc, prequantize=False, topology=True).to_dict()
        arcs = topo['arcs']
        users = [set() for _ in arcs]
        geoms = topo['objects']['data']['geometries']
        refs_by_feat = {}
        for g in geoms:
            i = g['properties']['i']
            if g['type'] == 'Polygon':
                polys = [g['arcs']]
            elif g['type'] == 'MultiPolygon':
                polys = g['arcs']
            else:
                polys = []
            refs_by_feat[i] = polys
            for poly in polys:
                for ring in poly:
                    for r in ring:
                        users[r if r >= 0 else ~r].add(i)
        areas = [f['geom'].area for f in rf]
        base = len(arcs_out)
        for ai, a in enumerate(arcs):
            us = users[ai]
            amin = min((areas[u] for u in us), default=1e12)
            tol = min(TOL_MAX, max(TOL_MIN, TOL_K * math.sqrt(amin)))
            pts = a
            if len(a) > 2:
                closed = tuple(a[0]) == tuple(a[-1])
                simp = list(LineString(a).simplify(tol, preserve_topology=False).coords)
                if closed and len(simp) < 4:
                    step = max(1, (len(a) - 1) // 3)
                    simp = [a[0], a[step], a[min(2 * step, len(a) - 2)], a[-1]]
                pts = simp
            q = to_canvas(tf[region], pts)
            ded = [q[0]] + [p for p0, p in zip(q, q[1:]) if p != p0]
            if len(ded) == 1:
                ded.append(ded[0])
            arcs_out.append(enc_arc(ded))
            # border classification for land outlines
            if kind == 'land':
                sts = {rf[u]['state'] for u in us}
                offs = {rf[u]['office'] for u in us}
                if len(sts) > 1:      # internal borders only; coasts come from zone outlines
                    border_state.append(base + ai)
                if len(offs) > 1:
                    border_office.append(base + ai)
        for i, f in enumerate(rf):
            polys = refs_by_feat.get(i, [])
            enc_polys = []
            for poly in polys:
                rings = []
                for ring in poly:
                    rings.append(enc_refs([(base + r) if r >= 0 else ~(base + ~r) for r in ring]))
                enc_polys.append(','.join(rings))
            f['g'] = ';'.join(enc_polys)
            # label point (canvas)
            gm = f['geom']
            big = max([gm] if gm.geom_type == 'Polygon' else list(gm.geoms), key=lambda p: p.area)
            try:
                lp = polylabel(big.simplify(math.sqrt(big.area) / 100), tolerance=math.sqrt(big.area) / 40)
            except Exception:
                lp = big.representative_point()
            (lx, ly), = to_canvas(tf[region], [(lp.x, lp.y)])
            f['lx'], f['ly'] = round(lx / Q, 1), round(ly / Q, 1)
    return {'arcs': '.'.join(arcs_out), 'stateArcs': enc_refs(sorted(border_state)),
            'officeArcs': enc_refs(sorted(border_office))}


# ================================================================ server verification
_listing = {}


def listing(dirpath, offline):
    """{name: 'dd-Mon-yyyy hh:mm'} for a tgftp directory ('' entries for subdirs end in /)."""
    dirpath = dirpath.strip('/')
    if dirpath in _listing:
        return _listing[dirpath]
    cache_file = CACHE / 'listings' / (dirpath.replace('/', '__') + '.html')
    raw = None
    if not offline:
        try:
            raw = fetch(TGFTP + dirpath + '/')
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            cache_file.write_text(raw, encoding='utf-8')
        except Exception as e:
            print('listing failed for %s: %s' % (dirpath, e), file=sys.stderr)
    if raw is None and cache_file.exists():
        raw = cache_file.read_text(encoding='utf-8')
    entries = {}
    if raw:
        for name, date in re.findall(r'<a href="([^"?/][^"]*)">[^<]*</a></td><td align="right">([^<]*?)\s*</td>', raw):
            entries[name] = date.strip()
    _listing[dirpath] = entries
    return entries


def get_products(dirpath, names, offline):
    """Download product texts (cached). Returns {name: text}."""
    cdir = CACHE / 'products'
    cdir.mkdir(parents=True, exist_ok=True)

    def one(n):
        p = cdir / n
        if not offline:
            try:
                p.write_bytes(fetch(TGFTP + dirpath + '/' + n, binary=True))
            except Exception as e:
                print('download failed %s: %s' % (n, e), file=sys.stderr)
        return n, p.read_text('latin-1') if p.exists() else ''
    with cf.ThreadPoolExecutor(8) as ex:
        return dict(ex.map(one, names))


UGC_START = re.compile(r'^[A-Z]{2}[ZC]\d{3}[->]')


def parse_ugc(text):
    zones, buf = set(), ''
    for line in text.splitlines():
        s = line.strip()
        if buf or UGC_START.match(s):
            buf += s
            if re.search(r'\d{6}-$', s):
                prefix = None
                for part in buf.rstrip('-').split('-')[:-1]:
                    m = re.fullmatch(r'([A-Z]{2}[ZC])?(\d{3})(?:>(?:[A-Z]{2}[ZC])?(\d{3}))?', part)
                    if not m:
                        continue
                    prefix = m.group(1) or prefix
                    if not prefix:
                        continue
                    a = int(m.group(2))
                    b = int(m.group(3)) if m.group(3) else a
                    for z in range(a, b + 1):
                        zones.add('%s%03d' % (prefix, z))
                buf = ''
            elif len(buf) > 2000:
                buf = ''
    return zones


def product_title(text):
    lines = [l.strip() for l in text.splitlines()]
    for i, l in enumerate(lines):
        if re.fullmatch(r'[A-Z]{3}[A-Z0-9]{1,3}', l) and i + 1 < len(lines):
            rest = [x for x in lines[i + 1:i + 6] if x]
            title = rest[0] if rest else ''
            issuer = next((x for x in rest[1:3] if x.lower().startswith(('national weather', 'nws', 'noaa'))), '')
            return title, issuer
    return '', ''


def station_office(station, stations):
    return stations.get(station.upper(), station[1:].upper())


def build_catalog(feats, offices, stations, offline):
    log, omitted = [], []
    items = {}

    def add_item(iid, label, group, dirpath, fname, mod, office='', note=''):
        items[iid] = {'label': label, 'group': group, 'dir': dirpath, 'file': fname,
                      'mod': mod_iso(mod), 'office': office, 'note': note}

    # ---- office products: AFD (fx), HWO (fl), ZFP (fp)
    zfp_ugcs = {}
    for sub, typ in (('fx', 'afd'), ('fl', 'hwo'), ('fp', 'zfp')):
        lst = listing('data/raw/' + sub, offline)
        names = []
        for n, mod in lst.items():
            m = re.fullmatch(r'f[xlp][a-z]{2}\d\d\.([a-z]{4})\.%s\.([a-z0-9]+)\.txt' % typ, n)
            if not m:
                continue
            if not is_fresh(mod):
                log.append(('stale', 'data/raw/' + sub, n, mod))
                continue
            names.append(n)
        texts = get_products('data/raw/' + sub, names, offline) if typ == 'zfp' else {}
        best = {}
        for n in names:
            m = re.fullmatch(r'f[xlp][a-z]{2}\d\d\.([a-z]{4})\.%s\.([a-z0-9]+)\.txt' % typ, n)
            iid = '%s-%s' % (typ.upper(), m.group(2).upper())
            if iid not in best or parse_mod(lst[n]) > parse_mod(lst[best[iid]]):
                best[iid] = n
        for iid, n in best.items():
            m = re.fullmatch(r'f[xlp][a-z]{2}\d\d\.([a-z]{4})\.%s\.([a-z0-9]+)\.txt' % typ, n)
            off = station_office(m.group(1), stations)
            city = offices.get(off, off)
            base = {'afd': 'Area forecast discussion', 'hwo': 'Hazardous weather outlook', 'zfp': 'Zone forecast product (all zones)'}[typ]
            label = '%s — %s' % (base, city)
            if m.group(2).upper() != off:
                label += ' (%s)' % m.group(2).upper()
            if typ == 'zfp':
                zfp_ugcs[iid] = parse_ugc(texts.get(n, ''))
            add_item(iid, label, 'office', 'data/raw/' + sub, n, lst[n], off)
            log.append(('ok', 'data/raw/' + sub, n, lst[n]))

    # ---- land zones: per-zone files, fresh; else ZFP fallback
    by_state = {}
    for f in feats['land']:
        by_state.setdefault(f['state'], []).append(f)
    zfp_for = {}
    for iid, ugcs in zfp_ugcs.items():
        for u in ugcs:
            zfp_for.setdefault(u, iid)
    zone_stats = {'file': 0, 'zfp': 0, 'none': 0}
    for st, fs in sorted(by_state.items()):
        d = 'data/forecasts/zone/' + st.lower()
        lst = listing(d, offline)
        for f in fs:
            fname = '%sz%s.txt' % (st.lower(), f['zone'])
            mod = lst.get(fname)
            if mod and is_fresh(mod):
                f['status'], f['mod'] = 'file', mod_iso(mod)
            elif f['ugc'] in zfp_for:
                f['status'], f['item'] = 'zfp', zfp_for[f['ugc']]
                f['why'] = ('zone file last updated ' + mod_iso(mod)) if mod else 'no zone file on server'
                log.append(('fallback', d, fname, mod or 'missing'))
            else:
                f['status'] = 'none'
                f['why'] = ('zone file last updated ' + mod_iso(mod)) if mod else 'no zone file on server'
                log.append(('omitted', d, fname, mod or 'missing'))
                omitted.append('%s (%s): %s, and no zone forecast product lists it' % (f['ugc'], f['name'], f['why']))
            zone_stats[f['status']] += 1

    # ---- marine: CWF / NSH / GLF, zones from UGC headers
    fz = listing('data/raw/fz', offline)
    mnames = [n for n, mod in fz.items() if re.fullmatch(r'fz[a-z]{2}\d\d\.[a-z]{4}\.(cwf|nsh|glf)\.[a-z0-9]+\.txt', n) and is_fresh(mod)]
    for n, mod in fz.items():
        if re.fullmatch(r'fz[a-z]{2}\d\d\.[a-z]{4}\.(cwf|nsh|glf)\.[a-z0-9]+\.txt', n) and not is_fresh(mod):
            log.append(('stale', 'data/raw/fz', n, mod))
    texts = get_products('data/raw/fz', mnames, offline)
    pref = {'cwf': 0, 'nsh': 1, 'glf': 2}
    zone_products = {}
    best = {}
    for n in mnames:
        m = re.fullmatch(r'fz[a-z]{2}\d\d\.([a-z]{4})\.(cwf|nsh|glf)\.([a-z0-9]+)\.txt', n)
        iid = '%s-%s' % (m.group(2).upper(), m.group(3).upper())
        if iid not in best or parse_mod(fz[n]) > parse_mod(fz[best[iid]]):
            best[iid] = n
    for iid, n in best.items():
        m = re.fullmatch(r'fz[a-z]{2}\d\d\.([a-z]{4})\.(cwf|nsh|glf)\.([a-z0-9]+)\.txt', n)
        ugcs = parse_ugc(texts.get(n, ''))
        if not ugcs:
            log.append(('no-ugc', 'data/raw/fz', n, fz[n]))
            continue
        off = station_office(m.group(1), stations)
        title, issuer = product_title(texts.get(n, ''))
        kind = {'cwf': 'Coastal waters forecast', 'nsh': 'Nearshore marine forecast', 'glf': 'Open lakes forecast'}[m.group(2)]
        label = '%s — %s' % (kind, offices.get(off, off))
        if m.group(3).upper() != off:
            label += ' (%s)' % m.group(3).upper()
        add_item(iid, label, 'marine', 'data/raw/fz', n, fz[n], off,
                 '%s. One file for many zones (%d), with a synopsis.' % (title or kind, len(ugcs)))
        items[iid]['zones'] = len(ugcs)
        log.append(('ok', 'data/raw/fz', n, fz[n]))
        for u in ugcs:
            zone_products.setdefault(u, []).append((pref[m.group(2)], iid))
    # ---- marine per-zone files: data/forecasts/marine/{coastal,near_shore,great_lakes}/<xx>/<ugc>.txt
    # Each holds just that zone's segment of the office product (much smaller over Winlink).
    own, own_stale = {}, {}
    for kind in ('coastal', 'near_shore', 'great_lakes'):
        base = 'data/forecasts/marine/' + kind
        for sub in sorted(listing(base, offline)):
            if not re.fullmatch(r'[a-z]+/', sub):
                continue
            d = base + '/' + sub[:-1]
            for n, mod in listing(d, offline).items():
                if not re.fullmatch(r'[a-z]{3}\d{3}\.txt', n):
                    continue
                u = n[:-4].upper()
                if is_fresh(mod):
                    if u not in own or parse_mod(mod) > parse_mod(own[u][1]):
                        own[u] = (d, mod)
                elif u not in own_stale or parse_mod(mod) > parse_mod(own_stale[u][1]):
                    own_stale[u] = (d, mod)
    mstats = {'own': 0, 'office': 0, 'none': 0}
    for f in feats['marine']:
        prods = [p[1] for p in sorted(zone_products.get(f['ugc'], []))]
        if f['ugc'] in own:
            d, mod = own[f['ugc']]
            f['item'], f['own'], f['alt'] = f['ugc'], d[len('data/forecasts/marine/'):], prods
            f['mod'] = mod_iso(mod)
            log.append(('ok', d, f['ugc'].lower() + '.txt', mod))
            mstats['own'] += 1
        elif prods:
            f['item'], f['alt'] = prods[0], prods[1:]
            if f['ugc'] in own_stale:
                d, mod = own_stale[f['ugc']]
                log.append(('stale', d, f['ugc'].lower() + '.txt', mod))
            mstats['office'] += 1
        else:
            f['item'] = None
            mstats['none'] += 1
            omitted.append('%s (%s): no current zone file and no current marine product lists this zone' % (f['ugc'], f['name']))

    # ---- offshore (titles from product text)
    onames = [n for n, mod in fz.items() if re.fullmatch(r'fz[a-z]{2}\d\d\.[a-z]{4}\.off\.[a-z0-9]+\.txt', n) and is_fresh(mod)]
    otexts = get_products('data/raw/fz', onames, offline)
    for n in sorted(onames):
        m = re.fullmatch(r'fz[a-z]{2}\d\d\.([a-z]{4})\.off\.([a-z0-9]+)\.txt', n)
        iid = 'OFF-' + m.group(2).upper()
        if iid in items:   # same AWIPS suffix from two centres: keep both, distinct ids
            iid ='OFF-%s-%s' % (m.group(2).upper(), m.group(1).upper())
        title, issuer = product_title(otexts.get(n, ''))
        add_item(iid, (title or 'Offshore forecast') + ' (%s)' % m.group(2).upper(), 'offshore', 'data/raw/fz', n, fz[n],
                 station_office(m.group(1), stations), issuer)
        log.append(('ok', 'data/raw/fz', n, fz[n]))
    # The two specific offshore names from the original spec, logged explicitly.
    for n in ('fznt23.knhc.off.nt3.txt', 'fznt31.knhc.off.n20.txt', 'fznt24.knhc.off.nt4.txt'):
        if n not in onames:
            log.append(('missing', 'data/raw/fz', n, fz.get(n, '')))
            omitted.append('data/raw/fz/' + n + ' (not on server or not current)')

    # ---- high seas
    hs = listing('data/forecasts/marine/high_seas', offline)
    for n, mod in sorted(hs.items()):
        if n.endswith('.txt') and is_fresh(mod):
            add_item('HSF-' + n[:-4], 'High seas: ' + n[:-4].replace('_', ' '), 'offshore',
                     'data/forecasts/marine/high_seas', n, mod)
            log.append(('ok', 'data/forecasts/marine/high_seas', n, mod))

    # ---- NHC tropical: baseline + storm slots per basin
    storms = {}
    for basin in ('atlantic', 'eastern_pacific', 'central_pacific'):
        base = 'data/hurricane_products/' + basin
        lst = listing(base, offline)
        if not lst:
            omitted.append(base + '/ (no listing)')
            continue
        wl = listing(base + '/weather', offline)
        for f in ('outlook.txt', 'discussion.txt', 'summary.txt'):
            if f in wl:
                add_item('NHC-%s-%s' % (basin, f[:-4]), 'NHC %s tropical weather %s' % (basin.replace('_', ' '), f[:-4]),
                         'nhc', base + '/weather', f, wl[f])
                log.append(('ok', base + '/weather', f, wl[f]))
            else:
                log.append(('missing', base + '/weather', f, ''))
                omitted.append('%s/weather/%s' % (base, f))
        storms[basin] = []
        for n in range(1, 10):
            d = '%s/storm_%d' % (base, n)
            if 'storm_%d/' % n not in lst:
                continue
            sl = listing(d, offline)
            got = False
            for f in ('advisory.txt', 'discussion.txt', 'update.txt', 'technical_advisory.txt'):
                if f in sl:
                    add_item('STORM-%s-%d-%s' % (basin, n, f[:-4]), f[:-4].replace('_', ' '), 'storm', d, f, sl[f])
                    log.append(('ok', d, f, sl[f]))
                    got = True
            if got:
                storms[basin].append(n)
            else:
                omitted.append(d + '/ (empty slot)')
    return items, storms, log, omitted, zone_stats, mstats


# ================================================================ output
def write_report(meta, feats, items, storms, log, omitted, skipped, zstats, mstats, built, size_kb, zyear, zipstats):
    L = ['# Build report', '', 'Built: %s. Output: dist/zone-mailer.html, %.0f KB.' % (built, size_kb), '',
         'Freshness rule: a server file not modified within %d days of the build is treated as retired.' % FRESH_DAYS, '',
         '## Zone data', '']
    for k, m in meta.items():
        L.append('- %s: `%s`, valid %s (%s)' % (k, m['zip'], m['valid'], m['page']))
    L += ['', '## Summary', '',
          '- Land zones on map: %d. Own zone file (fresh): %d. Fallback to office ZFP: %d. Not offered: %d.'
          % (len(feats['land']), zstats['file'], zstats['zfp'], zstats['none']),
          '- Marine zones on map: %d. Own zone file (fresh): %d. Office product only (zone listed in its UGC header): %d. Not offered: %d.'
          % (len(feats['marine']), mstats['own'], mstats['office'], mstats['none']),
          '- Products offered (office, marine, offshore, high seas, NHC): %d.' % len(items),
          '- NHC storm slots with files: %s' % ', '.join('%s %s' % (b, s) for b, s in storms.items()),
          '- ZIP codes (%s Census ZCTA Gazetteer): %d inside a zone, %d matched to the nearest zone (point in water),'
          ' %d not matched (outside the map); %d also list neighbouring zones.'
          % (zyear, zipstats.get('inside', 0), zipstats.get('nearest', 0), zipstats.get('none', 0), zipstats.get('extra', 0)),
          '', '## Zones left off the map', '']
    L += ['- %s %s: %s' % s for s in skipped] or ['- none']
    L += ['', '## Not offered', '']
    L += ['- ' + o for o in omitted] or ['- none']
    L += ['', '## Products offered', '', '| Item | Directory | File | Server last-modified (UTC) |', '|---|---|---|---|']
    for iid, it in sorted(items.items()):
        L.append('| %s | `%s` | `%s` | %s |' % (iid, it['dir'], it['file'], it['mod'] or '-'))
    L += ['', '## Land zones using the ZFP fallback', '']
    L += ['- `%s/%s` (%s)' % (d, f, m) for s, d, f, m in log if s == 'fallback'] or ['- none']
    L += ['', '## Stale product files ignored (older than %d days)' % FRESH_DAYS, '']
    L += ['- `%s/%s` (%s)' % (d, f, m) for s, d, f, m in log if s == 'stale'] or ['- none']
    REPORT.write_text('\n'.join(L) + '\n', encoding='utf-8')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--offline', action='store_true', help='use build/cache only')
    args = ap.parse_args()

    meta = get_shapefiles(args.offline)
    offices, stations = {}, {}
    for rec in read_zip(CACHE / meta['cwa']['zip'], dbf_only=True).iterRecords():
        d = rec.as_dict()
        offices[d['WFO']] = d['CITYSTATE'].strip()
        stations[d['FULLSTAID'].strip()] = d['WFO']
    offices.setdefault('STU', offices.get('PPG', 'Pago Pago AS'))

    print('reading shapefiles...')
    feats, skipped = load_features(meta)
    print('verifying server files...')
    items, storms, log, omitted, zstats, mstats = build_catalog(feats, offices, stations, args.offline)
    print('mapping ZIP codes...')
    zyear, zcta = get_zcta(args.offline)
    zips, zipstats = zip_index(feats['land'], zcta) if zcta else ('', {})
    print('  ZIPs:', zipstats)
    print('building topology...')
    tf = region_transforms(feats)
    land = encode_layer(feats['land'], tf, 'land')
    marine = encode_layer(feats['marine'], tf, 'marine')

    built = NOW.strftime('%Y-%m-%d %H:%M UTC')
    data = {
        'built': built, 'canvas': [W, H], 'q': Q,
        'zoneValid': meta['zones']['valid'], 'zoneZip': meta['zones']['zip'],
        'marineValid': meta['marine']['valid'], 'marineZip': meta['marine']['zip'],
        'insets': [{'label': r['label'], 'box': r['box']} for k, r in REGIONS.items() if r['label'] and k in tf],
        'offices': offices,
        'items': items,
        'storms': storms,
        'land': dict(land, z=[[f['ugc'], f['name'], f['office'], f['lx'], f['ly'],
                               {'file': '', 'zfp': 'zfp:' + f.get('item', '') + ':' + f.get('why', ''),
                                'none': 'none:' + f.get('why', '')}[f['status']]] for f in feats['land']],
                     g='!'.join(f['g'] for f in feats['land'])),
        'marine': dict(marine, z=[[f['ugc'], f['name'], f['office'], f['lx'], f['ly'], f.get('item') or '',
                                   ' '.join(f.get('alt', [])), f.get('own', '')] for f in feats['marine']],
                       g='!'.join(f['g'] for f in feats['marine'])),
        'omitted': omitted,
        'zips': zips, 'zipSrc': ('%s Census ZCTA Gazetteer' % zyear) if zips else '',
    }
    tpl = (SRC / 'template.html').read_text(encoding='utf-8')
    js_data = json.dumps(data, separators=(',', ':'), ensure_ascii=False).replace('</', '<\\/')
    out = (tpl.replace('/*@STYLE@*/', (SRC / 'style.css').read_text(encoding='utf-8'))
              .replace('/*@MAILER@*/', (SRC / 'mailer.js').read_text(encoding='utf-8'))
              .replace('/*@DATA@*/', 'var ZM_DATA=' + js_data + ';')
              .replace('/*@APP@*/', (SRC / 'app.js').read_text(encoding='utf-8')))
    DIST.mkdir(exist_ok=True)
    target = DIST / 'zone-mailer.html'
    target.write_text(out, encoding='utf-8', newline='\n')
    kb = target.stat().st_size / 1024
    write_report(meta, feats, items, storms, log, omitted, skipped, zstats, mstats, built, kb, zyear, zipstats)
    print('wrote %s (%.0f KB): %d land zones (%s), %d marine zones (%s), %d products, storms %s'
          % (target, kb, len(feats['land']), zstats, len(feats['marine']), mstats, len(items), storms))
    print('geometry: land arcs %.0f KB, marine arcs %.0f KB' % (len(land['arcs']) / 1024, len(marine['arcs']) / 1024))


if __name__ == '__main__':
    main()
