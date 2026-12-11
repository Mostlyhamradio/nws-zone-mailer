/* app.js - UI for zone-mailer.html. Uses ZoneMailer (mailer.js) and ZM_DATA (build output). */
(function () {
  'use strict';
  var D = ZM_DATA, M = ZoneMailer, Q = D.q;
  var SVGNS = 'http://www.w3.org/2000/svg';
  var $ = function (id) { return document.getElementById(id); };
  var svg = $('map');
  var items = D.items;
  var selected = [];                 // ordered item ids
  var zones = {};                    // ugc -> zone record
  var zoneList = [];
  var byItem = {};                   // item id -> [zone records] (marine + ZFP fallback)
  var STATES = {AL:'Alabama',AK:'Alaska',AS:'American Samoa',AZ:'Arizona',AR:'Arkansas',CA:'California',CO:'Colorado',CT:'Connecticut',DE:'Delaware',DC:'District of Columbia',FL:'Florida',GA:'Georgia',GU:'Guam',HI:'Hawaii',ID:'Idaho',IL:'Illinois',IN:'Indiana',IA:'Iowa',KS:'Kansas',KY:'Kentucky',LA:'Louisiana',ME:'Maine',MD:'Maryland',MA:'Massachusetts',MI:'Michigan',MN:'Minnesota',MS:'Mississippi',MO:'Missouri',MT:'Montana',NE:'Nebraska',NV:'Nevada',NH:'New Hampshire',NJ:'New Jersey',NM:'New Mexico',NY:'New York',NC:'North Carolina',ND:'North Dakota',MP:'Northern Mariana Islands',OH:'Ohio',OK:'Oklahoma',OR:'Oregon',PA:'Pennsylvania',PR:'Puerto Rico',RI:'Rhode Island',SC:'South Carolina',SD:'South Dakota',TN:'Tennessee',TX:'Texas',UT:'Utah',VT:'Vermont',VI:'U.S. Virgin Islands',VA:'Virginia',WA:'Washington',WV:'West Virginia',WI:'Wisconsin',WY:'Wyoming'};

  // ------------------------------------------------------------ helpers
  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'class') e.className = attrs[k]; else e.setAttribute(k, attrs[k]);
    });
    if (text != null) e.textContent = text;
    return e;
  }
  function officeName(o) { return (D.offices[o] || o) + ' (' + o + ')'; }

  // ------------------------------------------------------------ decode geometry
  var ALPH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', DEC = {};
  for (var i = 0; i < 64; i++) DEC[ALPH.charAt(i)] = i;
  function decInts(s) {
    var out = [], v = 0, mul = 1;
    for (var k = 0; k < s.length; k++) {
      var d = DEC[s.charAt(k)];
      if (d >= 32) { v += (d - 32) * mul; mul *= 32; }
      else { v += d * mul; out.push(v % 2 ? -(v + 1) / 2 : v / 2); v = 0; mul = 1; }
    }
    return out;
  }
  function decArcs(str) {
    return str.split('.').map(function (s) {
      var v = decInts(s), pts = [], x = 0, y = 0;
      for (var k = 0; k < v.length; k += 2) { x += v[k]; y += v[k + 1]; pts.push(x, y); }
      return pts;
    });
  }
  function decRefs(s) {
    var v = decInts(s), out = [], acc = 0;
    for (var k = 0; k < v.length; k++) { acc += v[k]; out.push(acc); }
    return out;
  }
  // Build an SVG path (quantized units, relative moves) + bbox for one zone.
  function ringPath(arcs, refs, bb) {
    var pts = [];
    refs.forEach(function (r, n) {
      var a = r >= 0 ? arcs[r] : arcs[~r], len = a.length / 2;
      for (var j = n === 0 ? 0 : 1; j < len; j++) {
        var idx = r >= 0 ? j : len - 1 - j;
        pts.push(a[2 * idx], a[2 * idx + 1]);
      }
    });
    if (pts.length < 6) return '';
    var s = 'M' + pts[0] + ' ' + pts[1] + 'l', px = pts[0], py = pts[1], parts = [];
    for (var k = 0; k < pts.length; k += 2) {
      var x = pts[k], y = pts[k + 1];
      if (x < bb[0]) bb[0] = x; if (y < bb[1]) bb[1] = y; if (x > bb[2]) bb[2] = x; if (y > bb[3]) bb[3] = y;
      if (k) { parts.push((x - px) + ' ' + (y - py)); px = x; py = y; }
    }
    return s + parts.join(' ').replace(/ -/g, '-') + 'z';
  }
  function linesPath(arcs, refs) {
    return refs.map(function (r) {
      var a = arcs[r], s = 'M' + a[0] + ' ' + a[1] + 'l', p = [];
      for (var k = 2; k < a.length; k += 2) p.push((a[k] - a[k - 2]) + ' ' + (a[k + 1] - a[k - 1]));
      return s + p.join(' ');
    }).join('');
  }

  function buildLayer(kind) {
    var L = D[kind], arcs = decArcs(L.arcs), geoms = L.g.split('!'), html = [];
    L.z.forEach(function (row, n) {
      var bb = [1e9, 1e9, -1e9, -1e9], d = '';
      if (geoms[n]) geoms[n].split(';').forEach(function (poly) {
        poly.split(',').forEach(function (ring) { if (ring) d += ringPath(arcs, decRefs(ring), bb); });
      });
      var z = { ugc: row[0], name: row[1], office: row[2], lx: row[3], ly: row[4], kind: kind, bb: bb.map(function (v) { return v / Q; }) };
      if (kind === 'land') {
        var st = row[5] || '';
        z.state = z.ugc.slice(0, 2);
        if (st === '') { z.item = z.ugc; z.status = 'file'; }
        else if (st.indexOf('zfp:') === 0) { var p = st.split(':'); z.item = p[1]; z.status = 'zfp'; z.why = p.slice(2).join(':'); }
        else { z.item = null; z.status = 'none'; z.why = st.slice(5); }
      } else {
        z.item = row[5] || null; z.status = z.item ? 'marine' : 'none';
        z.alt = row[6] ? row[6].split(' ') : [];
        if (row[7]) { z.status = 'file'; z.dir = 'data/forecasts/marine/' + row[7]; }
        if (!z.item) z.why = 'no current zone file, and no current marine product lists this zone';
      }
      zones[z.ugc] = z; zoneList.push(z);
      if (z.item && z.item !== z.ugc) (byItem[z.item] = byItem[z.item] || []).push(z);
      html.push('<path class="zone ' + kind + (z.item ? '' : ' disabled') + (z.status === 'zfp' ? ' fallback' : '') +
        '" id="z-' + z.ugc + '" data-ugc="' + z.ugc + '" d="' + d + '"/>');
    });
    var g = $('lyr-' + kind);
    g.innerHTML = '<g transform="scale(' + (1 / Q) + ')">' + html.join('') + '</g>';
    if (kind === 'land') {
      $('lyr-states').innerHTML = '<g transform="scale(' + (1 / Q) + ')"><path class="stateline" d="' + linesPath(arcs, decRefs(L.stateArcs)) + '"/></g>';
      $('lyr-offices').innerHTML = '<g transform="scale(' + (1 / Q) + ')"><path class="officeline" d="' + linesPath(arcs, decRefs(L.officeArcs)) + '"/></g>';
    }
  }

  // ------------------------------------------------------------ items
  function getItem(id) {
    if (items[id]) return items[id];
    var z = zones[id];
    if (z && z.kind === 'land' && z.status === 'file') {
      var st = z.state.toLowerCase();
      return { label: z.ugc + ' ' + z.name, group: 'zone', dir: 'data/forecasts/zone/' + st, file: st + 'z' + z.ugc.slice(3) + '.txt', office: z.office, mod: '' };
    }
    if (z && z.kind === 'marine' && z.status === 'file') {
      return { label: z.ugc + ' ' + z.name, group: 'zone', dir: z.dir, file: z.ugc.toLowerCase() + '.txt', office: z.office, mod: '' };
    }
    return null;
  }
  function pathOf(it) { return it.dir + '/' + it.file; }
  function isOn(id) { return selected.indexOf(id) !== -1; }
  function zoneText(z) {
    var head = z.ugc + ' — ' + z.name + ' · ' + officeName(z.office);
    var it = z.item && getItem(z.item);
    if (!it) return { head: head, body: 'Not available: ' + (z.why || 'not found on server at build time') + '.' };
    if (z.status === 'zfp') return { head: head, body: 'No current zone file (' + z.why + '). Selecting it requests the whole-office product instead: ' + pathOf(it) + '.' };
    if (z.kind === 'marine' && z.status === 'file') {
      var whole = z.alt.filter(getItem).map(function (a) { var w = getItem(a); return w.label + ' (' + pathOf(w) + ', ' + (w.zones || 'all') + ' zones + synopsis)'; });
      return { head: head, body: 'Requests ' + pathOf(it) + ' — this zone only.' + (whole.length ? ' Whole-area option in the office products: ' + whole.join('; ') + '.' : '') };
    }
    if (z.kind === 'marine') {
      var alt = z.alt.filter(getItem).map(function (a) { return getItem(a).label; });
      return { head: head, body: 'Requests ' + pathOf(it) + ' — ' + it.note + (alt.length ? ' Also covered by: ' + alt.join('; ') + '.' : '') };
    }
    return { head: head, body: 'Requests ' + pathOf(it) + '.' };
  }

  // ------------------------------------------------------------ selection
  function toggle(id, force) {
    if (!id || !getItem(id)) return;
    var on = isOn(id), want = force == null ? !on : force;
    if (want && !on) selected.push(id);
    if (!want && on) selected.splice(selected.indexOf(id), 1);
    render();
  }
  function setMany(ids, on) {
    ids.forEach(function (id) {
      if (!getItem(id)) return;
      var i = selected.indexOf(id);
      if (on && i === -1) selected.push(id);
      if (!on && i !== -1) selected.splice(i, 1);
    });
    render();
  }
  function save() { try { localStorage.setItem('zm-selected', JSON.stringify(selected)); } catch (e) {} }
  function load() {
    try { var s = JSON.parse(localStorage.getItem('zm-selected') || '[]'); if (Array.isArray(s)) selected = s.filter(getItem); } catch (e) {}
  }

  // ------------------------------------------------------------ option rows
  function optRow(id, label, extra) {
    var it = getItem(id);
    var lab = el('label', { class: 'opt' });
    var cb = el('input', { type: 'checkbox', 'data-item': id || '' });
    if (!it) cb.disabled = true;
    cb.checked = !!it && isOn(id);
    cb.addEventListener('change', function () { toggle(id, cb.checked); });
    var span = el('span', null, label || (it ? it.label : ''));
    span.appendChild(el('small', null, it ? pathOf(it) + (it.mod ? ' · server copy ' + it.mod + ' UTC at build' : '') : (extra || 'not available')));
    lab.appendChild(cb); lab.appendChild(span);
    return lab;
  }

  // ------------------------------------------------------------ office panel
  var offSel = $('office');
  function fillOffices() {
    var codes = {};
    zoneList.forEach(function (z) { codes[z.office] = 1; });
    Object.keys(items).forEach(function (k) { if (items[k].office && (items[k].group === 'office' || items[k].group === 'marine')) codes[items[k].office] = 1; });
    Object.keys(codes).sort(function (a, b) { return officeName(a).localeCompare(officeName(b)); }).forEach(function (o) {
      offSel.appendChild(el('option', { value: o }, officeName(o)));
    });
  }
  function showOffice(o) {
    offSel.value = o;
    var box = $('office-items');
    box.textContent = '';
    $('office-name').textContent = o ? officeName(o) : '';
    if (!o) return;
    var ids = Object.keys(items).filter(function (k) { return items[k].office === o && (items[k].group === 'office' || items[k].group === 'marine'); });
    var order = { AFD: 0, HWO: 1, ZFP: 2, CWF: 3, NSH: 4, GLF: 5 };
    ids.sort(function (a, b) { return (order[a.split('-')[0]] - order[b.split('-')[0]]) || a.localeCompare(b); });
    if (!ids.length) box.appendChild(el('p', { class: 'hint' }, 'No current office products found on the server for this office.'));
    ids.forEach(function (id) {
      var row = optRow(id);
      if (items[id].group === 'marine') row.querySelector('small').textContent += ' · ' + items[id].note;
      box.appendChild(row);
    });
  }
  offSel.addEventListener('change', function () {
    showOffice(offSel.value);
    if (offSel.value) zoomToZones(zoneList.filter(function (z) { return z.office === offSel.value && z.kind === 'land'; }));
  });

  // ------------------------------------------------------------ NHC + offshore
  var basinSel = $('basin'), stormSel = $('storm-n');
  function fillNHC() {
    Object.keys(D.storms).forEach(function (b) { basinSel.appendChild(el('option', { value: b }, b.replace('_', ' '))); });
    basinSel.addEventListener('change', function () { fillStormSlots(); buildNHC(); });
    stormSel.addEventListener('change', function () {
      var kinds = [];
      selected.slice().forEach(function (id) {
        var m = /^STORM-([a-z_]+)-(\d)-(.+)$/.exec(id);
        if (m && m[1] === basinSel.value) { kinds.push(m[3]); selected.splice(selected.indexOf(id), 1); }
      });
      kinds.forEach(function (k) { var id = stormId(k); if (getItem(id)) selected.push(id); });
      buildStorm(); render();
    });
    fillStormSlots(); buildNHC();
  }
  function fillStormSlots() {
    stormSel.textContent = '';
    var slots = D.storms[basinSel.value] || [];
    if (!slots.length) { stormSel.appendChild(el('option', { value: '' }, 'none on server')); stormSel.disabled = true; }
    else stormSel.disabled = false;
    slots.forEach(function (n) { stormSel.appendChild(el('option', { value: String(n) }, 'storm_' + n)); });
  }
  var STORM_KINDS = ['advisory', 'discussion', 'update', 'technical_advisory'];
  function stormId(k) { return 'STORM-' + basinSel.value + '-' + stormSel.value + '-' + k; }
  function stormIds() { return STORM_KINDS.map(stormId); }
  function baseIds() { return ['outlook', 'discussion', 'summary'].map(function (k) { return 'NHC-' + basinSel.value + '-' + k; }); }
  function buildNHC() {
    var box = $('nhc-base'); box.textContent = '';
    baseIds().forEach(function (id) { box.appendChild(optRow(id, null, 'not on server at build time')); });
    buildStorm();
  }
  function buildStorm() {
    var box = $('storm-files'); box.textContent = '';
    STORM_KINDS.forEach(function (k) { box.appendChild(optRow(stormId(k), k.replace('_', ' '), 'storm files not available')); });
    var all = el('button', { type: 'button', class: 'secondary' }, 'All four storm files');
    all.disabled = !stormSel.value;
    all.addEventListener('click', function () { setMany(stormIds(), true); });
    box.appendChild(all);
  }
  function buildOffshore() {
    var box = $('offshore');
    var ids = Object.keys(items).filter(function (k) { return items[k].group === 'offshore'; });
    ids.sort(function (a, b) { return items[a].label.localeCompare(items[b].label); });
    ids.forEach(function (id) { box.appendChild(optRow(id)); });
  }

  // ------------------------------------------------------------ ZIP codes
  // D.zips: varints per ZIP -> zip delta, main zone delta, extra count, extra zone offsets.
  var zipIndex = null;
  function zipLookup(zip) {
    if (!D.zips) return null;
    if (!zipIndex) {
      zipIndex = {};
      var v = decInts(D.zips), zc = 0, main = 0;
      for (var k = 0; k < v.length;) {
        zc += v[k++]; main += v[k++];
        var n = v[k++], extra = [];
        for (var j = 0; j < n; j++) extra.push(main + v[k++]);
        zipIndex[('0000' + zc).slice(-5)] = [main].concat(extra);
      }
    }
    var hit = zipIndex[zip];
    return hit ? hit.map(function (i) { return zones[D.land.z[i][0]]; }) : null;
  }
  function zoneRow(z, prefix) {
    var row = el('div', { class: 'res' });
    var lab = optRow(z.item, (prefix || '') + z.ugc + ' ' + z.name + ' · ' + z.office + (z.status === 'zfp' ? ' (office ZFP)' : ''), z.why);
    var b = el('button', { type: 'button', class: 'secondary small' }, 'Show');
    b.addEventListener('click', function () { zoomToZones([z]); showInfo(z); showOffice(z.office); });
    row.appendChild(lab); row.appendChild(b);
    return row;
  }
  function zipResults(q) {
    if (!/^\d{5}$/.test(q)) {
      results.appendChild(el('p', { class: 'hint' }, 'Type all 5 digits of the ZIP code.'));
      return;
    }
    var zs = zipLookup(q);
    if (!zs) {
      results.appendChild(el('p', { class: 'hint' }, 'ZIP ' + q + ' is not in the Census ZIP list (PO-box-only and some business ZIPs are not). Try a nearby ZIP or the place name.'));
      return;
    }
    zoomToZones(zs); showInfo(zs[0]); showOffice(zs[0].office);
    results.appendChild(el('p', { class: 'hint' }, 'ZIP ' + q + ' is in:'));
    results.appendChild(zoneRow(zs[0]));
    if (zs.length > 1) {
      results.appendChild(el('p', { class: 'hint' }, 'This ZIP area is large or near a zone border, so parts of it may be in:'));
      zs.slice(1).forEach(function (z) { results.appendChild(zoneRow(z)); });
    }
  }

  // ------------------------------------------------------------ search
  var qIn = $('q'), results = $('results');
  function search() {
    var q = qIn.value.trim().toLowerCase();
    results.textContent = '';
    if (q.length < 2) { results.hidden = true; return; }
    if (/^\d{3,}$/.test(q)) { zipResults(q); results.hidden = false; return; }
    var hits = [];
    zoneList.forEach(function (z) {
      var off = (D.offices[z.office] || '').toLowerCase();
      var score = z.ugc.toLowerCase() === q ? 0 : z.ugc.toLowerCase().indexOf(q) === 0 ? 1 :
        z.name.toLowerCase().indexOf(q) !== -1 ? 2 : (z.office.toLowerCase() === q || off.indexOf(q) !== -1) ? 3 : -1;
      if (score >= 0) hits.push({ s: score, z: z });
    });
    hits.sort(function (a, b) { return a.s - b.s || a.z.ugc.localeCompare(b.z.ugc); });
    var prod = Object.keys(items).filter(function (k) {
      var it = items[k];
      return (it.label + ' ' + it.file + ' ' + (D.offices[it.office] || '')).toLowerCase().indexOf(q) !== -1;
    }).slice(0, 12);
    hits.slice(0, 40).forEach(function (h) { results.appendChild(zoneRow(h.z)); });
    prod.forEach(function (id) { var row = el('div', { class: 'res' }); row.appendChild(optRow(id)); results.appendChild(row); });
    if (!hits.length && !prod.length) results.appendChild(el('p', { class: 'hint' }, 'No matches.'));
    else if (hits.length > 40) results.appendChild(el('p', { class: 'hint' }, (hits.length - 40) + ' more zones match; refine the search.'));
    results.hidden = false;
  }
  qIn.addEventListener('input', search);

  // ------------------------------------------------------------ render
  function render() {
    zoneList.forEach(function (z) {
      var p = $('z-' + z.ugc);
      if (p) p.classList.toggle('on', !!z.item && isOn(z.item));
    });
    Array.prototype.forEach.call(document.querySelectorAll('input[data-item]'), function (cb) {
      var id = cb.getAttribute('data-item'); cb.checked = !!id && isOn(id);
    });
    var ul = $('selected'); ul.textContent = '';
    selected.forEach(function (id) {
      var it = getItem(id), li = el('li'), t = el('span', null, it.label);
      var sub = pathOf(it) + (it.mod ? ' · server copy ' + it.mod + ' UTC at build' : '');
      if (it.group === 'marine') sub += ' · ' + it.note;
      if (byItem[id] && it.group === 'office') sub += ' · covers ' + byItem[id].map(function (z) { return z.ugc; }).join(', ') + ' (no current zone files)';
      t.appendChild(el('small', null, sub));
      var b = el('button', { type: 'button', 'aria-label': 'Remove ' + it.label }, '×');
      b.addEventListener('click', function () { toggle(id, false); });
      li.appendChild(t); li.appendChild(b); ul.appendChild(li);
    });
    $('count').textContent = selected.length;

    var emails = M.buildEmails(selected.map(function (id) { var it = getItem(id); return { dir: it.dir, file: it.file }; }));
    lastEmails = emails;
    $('ecount').textContent = emails.length;
    var box = $('emails'); box.textContent = '';
    if (!emails.length) box.appendChild(el('p', { class: 'hint' }, 'Select zones or products to build emails.'));
    emails.forEach(function (e, n) {
      var card = el('div', { class: 'email' });
      card.appendChild(el('h3', null, 'Email ' + (n + 1) + ' of ' + emails.length + ' — ' + e.dir));
      var hdr = el('div', { class: 'hdr' });
      hdr.appendChild(el('span', null, 'To')); hdr.appendChild(el('code', null, e.to)); hdr.appendChild(copyBtn('Copy', e.to, 'To address'));
      hdr.appendChild(el('span', null, 'Subject')); hdr.appendChild(el('code', null, e.subject)); hdr.appendChild(copyBtn('Copy', e.subject, 'Subject'));
      card.appendChild(hdr);
      card.appendChild(el('pre', { 'aria-label': 'Body' }, e.body));
      var act = el('div', { class: 'actions' });
      act.appendChild(copyBtn('Copy body', e.body, 'Body'));
      var w = el('button', { type: 'button', class: 'secondary' }, 'Copy with headers');
      w.addEventListener('click', function () { copy(M.formatEmail(e), 'Email ' + (n + 1)); });
      act.appendChild(w); card.appendChild(act); box.appendChild(card);
    });
    $('copyall').disabled = !emails.length;
    save();
  }
  var lastEmails = [];

  // ------------------------------------------------------------ copy
  function copyBtn(label, text, what) {
    var b = el('button', { type: 'button', 'aria-label': 'Copy ' + what }, label);
    b.addEventListener('click', function () { copy(text, what); });
    return b;
  }
  function fallbackCopy(text) {
    var ta = el('textarea'); ta.value = text; ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.top = '-1000px';
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
    var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta); return ok;
  }
  function copy(text, what) {
    var done = function (ok) { toast(ok ? what + ' copied.' : 'Copy blocked by the browser: select the text and copy it by hand.'); };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallbackCopy(text)); });
    else done(fallbackCopy(text));
  }
  var toastTimer;
  function toast(msg) { var t = $('toast'); t.textContent = msg; clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.textContent = ''; }, 3000); }

  // ------------------------------------------------------------ map view
  var base = { x: 0, y: 0, w: D.canvas[0], h: D.canvas[1] }, view = { x: 0, y: 0, w: base.w, h: base.h };
  var MINW = 4;
  $('sea').setAttribute('width', base.w); $('sea').setAttribute('height', base.h);
  function applyView() {
    svg.setAttribute('viewBox', [view.x, view.y, view.w, view.h].map(function (v) { return v.toFixed(3); }).join(' '));
    scheduleLabels();
  }
  function clampView() {
    view.w = Math.min(base.w, Math.max(MINW, view.w)); view.h = view.w * base.h / base.w;
    view.x = Math.min(base.x + base.w - view.w, Math.max(base.x, view.x));
    view.y = Math.min(base.y + base.h - view.h, Math.max(base.y, view.y));
  }
  function zoomAt(f, cx, cy) {
    var nw = Math.min(base.w, Math.max(MINW, view.w / f)), k = nw / view.w;
    view.x = cx - (cx - view.x) * k; view.y = cy - (cy - view.y) * k; view.w = nw; clampView(); applyView();
  }
  function zoomToZones(list) {
    if (!list.length) return;
    var bb = [1e9, 1e9, -1e9, -1e9];
    list.forEach(function (z) { bb[0] = Math.min(bb[0], z.bb[0]); bb[1] = Math.min(bb[1], z.bb[1]); bb[2] = Math.max(bb[2], z.bb[2]); bb[3] = Math.max(bb[3], z.bb[3]); });
    var w = Math.max(bb[2] - bb[0], (bb[3] - bb[1]) * base.w / base.h) * 1.25;
    w = Math.max(w, MINW * 2);
    view.w = w; view.h = w * base.h / base.w;
    view.x = (bb[0] + bb[2]) / 2 - view.w / 2; view.y = (bb[1] + bb[3]) / 2 - view.h / 2;
    clampView(); applyView();
  }
  function toSvg(cx, cy) { var r = svg.getBoundingClientRect(); return { x: view.x + (cx - r.left) / r.width * view.w, y: view.y + (cy - r.top) / r.height * view.h }; }
  $('z-in').addEventListener('click', function () { zoomAt(2, view.x + view.w / 2, view.y + view.h / 2); });
  $('z-out').addEventListener('click', function () { zoomAt(0.5, view.x + view.w / 2, view.y + view.h / 2); });
  $('z-reset').addEventListener('click', function () { view = { x: 0, y: 0, w: base.w, h: base.h }; applyView(); });
  svg.addEventListener('wheel', function (ev) { ev.preventDefault(); var p = toSvg(ev.clientX, ev.clientY); zoomAt(ev.deltaY < 0 ? 1.3 : 1 / 1.3, p.x, p.y); }, { passive: false });

  // labels: only when zoomed in, only what is in view
  var labelPending = false;
  function scheduleLabels() { if (!labelPending) { labelPending = true; requestAnimationFrame(drawLabels); } }
  function drawLabels() {
    labelPending = false;
    var g = $('labels'); g.textContent = '';
    if (!$('t-labels').checked || view.w > base.w / 3.5) return;
    var fs = view.w / 70, frag = document.createDocumentFragment(), n = 0;
    var showLand = $('t-land').checked, showMarine = $('t-marine').checked;
    for (var k = 0; k < zoneList.length && n < 400; k++) {
      var z = zoneList[k];
      if ((z.kind === 'land' && !showLand) || (z.kind === 'marine' && !showMarine)) continue;
      if (z.lx < view.x || z.lx > view.x + view.w || z.ly < view.y || z.ly > view.y + view.h) continue;
      if (z.bb[2] - z.bb[0] < view.w / 30) continue;
      var t = document.createElementNS(SVGNS, 'text');
      t.setAttribute('x', z.lx); t.setAttribute('y', z.ly);
      t.setAttribute('class', 'lbl ' + z.kind); t.setAttribute('font-size', (z.kind === 'marine' ? fs * 0.85 : fs).toFixed(3));
      t.textContent = z.ugc; frag.appendChild(t); n++;
    }
    g.appendChild(frag);
  }

  // pointer: tap/click selects, drag pans, pinch zooms
  var pointers = {}, drag = null, pinch = null;
  svg.addEventListener('pointerdown', function (ev) {
    pointers[ev.pointerId] = { x: ev.clientX, y: ev.clientY };
    var ids = Object.keys(pointers);
    if (ids.length === 1) drag = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false, target: ev.target };
    else if (ids.length === 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), w: view.w, c: toSvg((a.x + b.x) / 2, (a.y + b.y) / 2) }; drag = null;
    }
  });
  svg.addEventListener('pointermove', function (ev) {
    if (pointers[ev.pointerId]) pointers[ev.pointerId] = { x: ev.clientX, y: ev.clientY };
    var ids = Object.keys(pointers);
    if (pinch && ids.length === 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d > 0) zoomAt(view.w / (pinch.w * pinch.d / d), pinch.c.x, pinch.c.y);
      return;
    }
    if (drag) {
      var dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 6) { drag.moved = true; try { svg.setPointerCapture(ev.pointerId); } catch (e) {} }
      if (drag.moved) {
        var r = svg.getBoundingClientRect();
        view.x = drag.vx - dx / r.width * view.w; view.y = drag.vy - dy / r.height * view.h;
        clampView(); applyView(); hideTip(); return;
      }
    }
    if (ev.pointerType === 'mouse') hover(ev);
  });
  function endPointer(ev) {
    var wasDrag = drag;
    delete pointers[ev.pointerId];
    if (Object.keys(pointers).length < 2) pinch = null;
    if (ev.type === 'pointerup' && wasDrag && !wasDrag.moved && !Object.keys(pointers).length) {
      var t = wasDrag.target;
      if (t && t.classList && t.classList.contains('zone')) activate(zones[t.getAttribute('data-ugc')]);
    }
    drag = null;
  }
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('pointerleave', function (ev) { if (ev.pointerType === 'mouse') hideTip(); });

  function activate(z) {
    showInfo(z);
    if (offSel.value !== z.office) showOffice(z.office);
    if (!z.item) return;
    toggle(z.item);
    if (byItem[z.item]) flash(byItem[z.item]);
  }
  function flash(list) {
    list.forEach(function (z) { var p = $('z-' + z.ugc); p.classList.add('hl'); setTimeout(function () { p.classList.remove('hl'); }, 700); });
  }
  function showInfo(z) {
    var t = zoneText(z), info = $('info'); info.textContent = '';
    info.appendChild(el('strong', null, t.head)); info.appendChild(document.createTextNode(' — ' + t.body));
  }
  var tip = $('tip');
  function hover(ev) {
    var t = ev.target;
    if (!t.classList || !t.classList.contains('zone')) return hideTip();
    var txt = zoneText(zones[t.getAttribute('data-ugc')]);
    tip.textContent = ''; tip.appendChild(el('strong', null, txt.head)); tip.appendChild(el('div', null, txt.body)); tip.hidden = false;
    var r = $('mapwrap').getBoundingClientRect(), x = ev.clientX - r.left + 14, y = ev.clientY - r.top + 14;
    if (x + 320 > r.width) x = Math.max(4, ev.clientX - r.left - 330);
    if (y + 110 > r.height) y = Math.max(4, ev.clientY - r.top - 120);
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  }
  function hideTip() { tip.hidden = true; }

  // layers
  [['t-land', 'lyr-land'], ['t-marine', 'lyr-marine'], ['t-states', 'lyr-states'], ['t-offices', 'lyr-offices']].forEach(function (p) {
    $(p[0]).addEventListener('change', function () { $(p[1]).style.display = $(p[0]).checked ? '' : 'none'; scheduleLabels(); });
  });
  $('t-labels').addEventListener('change', scheduleLabels);

  // state jump
  function fillStates() {
    var sts = {};
    zoneList.forEach(function (z) { if (z.kind === 'land') sts[z.state] = 1; });
    Object.keys(sts).sort(function (a, b) { return (STATES[a] || a).localeCompare(STATES[b] || b); }).forEach(function (s) {
      $('state-jump').appendChild(el('option', { value: s }, (STATES[s] || s) + ' (' + s + ')'));
    });
    $('state-jump').addEventListener('change', function () {
      var s = $('state-jump').value;
      if (s) zoomToZones(zoneList.filter(function (z) { return z.kind === 'land' && z.state === s; }));
    });
  }

  // insets
  function drawInsets() {
    var g = $('insets'), h = '';
    D.insets.forEach(function (i) {
      var b = i.box;
      h += '<rect class="inset" x="' + b[0] + '" y="' + b[1] + '" width="' + (b[2] - b[0]) + '" height="' + (b[3] - b[1]) + '"/>' +
        '<text class="insetlbl" x="' + (b[0] + 3) + '" y="' + (b[1] + 9) + '">' + i.label + '</text>';
    });
    g.innerHTML = h;
  }

  // presets
  $('p-metro').addEventListener('click', function () { setMany(['FLZ072', 'CWF-MFL', 'NHC-atlantic-outlook'], true); });
  $('p-storm').addEventListener('click', function () {
    var extra = basinSel.value === 'atlantic' ? ['OFF-NT3', 'OFF-N20'] : [];
    setMany(baseIds().concat(stormSel.value ? stormIds() : [], extra), true);
  });
  $('clear').addEventListener('click', function () { selected = []; render(); });
  $('copyall').addEventListener('click', function () { if (lastEmails.length) copy(M.formatAll(lastEmails), 'All ' + lastEmails.length + ' emails'); });

  // footer
  $('dates').textContent = 'Zone data valid ' + D.zoneValid + ' (' + D.zoneZip + '), marine zones valid ' + D.marineValid + ' (' + D.marineZip +
    '). Built ' + D.built + '. Server file times shown are as of the build.';
  D.omitted.forEach(function (o) { $('omitted').appendChild(el('li', null, o)); });

  // init
  drawInsets();
  buildLayer('marine');
  buildLayer('land');
  fillStates(); fillOffices(); fillNHC(); buildOffshore();
  applyView();
  load();
  render();
  window.__zm = {
    select: function (ids) { setMany(ids, true); },
    emails: function () { return lastEmails; },
    zip: function (z) { var r = zipLookup(z); return r && r.map(function (x) { return x.ugc; }); },
    focus: function (ugc) { zoomToZones([zones[ugc]]); },
    zone: function (ugc) { var z = zones[ugc]; return { bb: z.bb, lx: z.lx, ly: z.ly, item: z.item, status: z.status }; }
  };
})();
