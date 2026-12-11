// node --test tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const M = require('../src/mailer.js');

const TO = 'NWS.FTPMail.OPS@noaa.gov';
const FLZ072 = { dir: 'data/forecasts/zone/fl', file: 'flz072.txt' };
const CWF_MFL = { dir: 'data/raw/fz', file: 'fzus52.kmfl.cwf.mfl.txt' };
const NHC_OUTLOOK = { dir: 'data/hurricane_products/atlantic/weather', file: 'outlook.txt' };

function assertClean(emails) {
  for (const e of emails) {
    assert.deepEqual(M.lintBody(e.body), [], 'lint problems in ' + e.dir);
    for (const line of e.body.split('\n')) {
      assert.equal(line, line.trim(), 'whitespace: ' + JSON.stringify(line));
      if (line.startsWith('cd ')) assert.ok(!line.slice(3).includes('/'), 'chained cd: ' + line);
    }
    assert.ok(!/\r/.test(e.body), 'CR in body');
    assert.ok(!/\n$/.test(e.body), 'trailing newline in body');
    assert.equal(e.to, TO);
    assert.equal(e.subject, e.subject.trim());
    assert.ok(e.subject.length > 0 && e.subject.length <= 20, 'subject short');
  }
}

test('(a) FLZ072 only', () => {
  const emails = M.buildEmails([FLZ072]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].body, 'open\ncd data\ncd forecasts\ncd zone\ncd fl\nget flz072.txt\nquit');
  assert.equal(emails[0].subject, 'z72');
  assert.equal(M.formatEmail(emails[0]),
    'To: NWS.FTPMail.OPS@noaa.gov\nSubject: z72\n\nopen\ncd data\ncd forecasts\ncd zone\ncd fl\nget flz072.txt\nquit');
  assertClean(emails);
});

test('(b) FLZ072 + Miami coastal waters + NHC outlook -> 3 emails', () => {
  const emails = M.buildEmails([FLZ072, CWF_MFL, NHC_OUTLOOK]);
  assert.equal(emails.length, 3);
  assert.deepEqual(emails.map((e) => e.dir),
    ['data/forecasts/zone/fl', 'data/raw/fz', 'data/hurricane_products/atlantic/weather']);
  assert.equal(emails[0].body, 'open\ncd data\ncd forecasts\ncd zone\ncd fl\nget flz072.txt\nquit');
  assert.equal(emails[1].body, 'open\ncd data\ncd raw\ncd fz\nget fzus52.kmfl.cwf.mfl.txt\nquit');
  assert.equal(emails[2].body, 'open\ncd data\ncd hurricane_products\ncd atlantic\ncd weather\nget outlook.txt\nquit');
  assert.deepEqual(emails.map((e) => e.subject), ['z72', 'fz', 'weather']);
  assertClean(emails);
});

test('(c) NHC storm_2 with all four files', () => {
  const dir = 'data/hurricane_products/atlantic/storm_2';
  const emails = M.buildEmails(['advisory.txt', 'discussion.txt', 'update.txt', 'technical_advisory.txt']
    .map((file) => ({ dir, file })));
  assert.equal(emails.length, 1);
  assert.equal(emails[0].subject, 'storm2');
  assert.equal(emails[0].body, [
    'open', 'cd data', 'cd hurricane_products', 'cd atlantic', 'cd storm_2',
    'get advisory.txt', 'get discussion.txt', 'get update.txt', 'get technical_advisory.txt', 'quit',
  ].join('\n'));
  assertClean(emails);
});

test('several zones in one directory share one email; duplicates dropped', () => {
  const emails = M.buildEmails([
    { dir: 'data/forecasts/zone/fl', file: 'flz071.txt' }, FLZ072,
    { dir: 'data/forecasts/zone/fl', file: 'flz172.txt' }, FLZ072,
  ]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].subject, 'z71 z72 z172');
  assert.equal(emails[0].body,
    'open\ncd data\ncd forecasts\ncd zone\ncd fl\nget flz071.txt\nget flz072.txt\nget flz172.txt\nquit');
  assertClean(emails);
});

test('same directory from different presets merges (offshore + coastal waters)', () => {
  const emails = M.buildEmails([CWF_MFL, { dir: 'data/raw/fz', file: 'fznt23.knhc.off.nt3.txt' }]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].body, 'open\ncd data\ncd raw\ncd fz\nget fzus52.kmfl.cwf.mfl.txt\nget fznt23.knhc.off.nt3.txt\nquit');
});

test('formatAll separates emails clearly', () => {
  const all = M.formatAll(M.buildEmails([FLZ072, CWF_MFL]));
  assert.ok(all.startsWith('=== Email 1 of 2 ===\nTo: NWS.FTPMail.OPS@noaa.gov\nSubject: z72\n\nopen\n'));
  assert.ok(all.includes('\n\n=== Email 2 of 2 ===\nTo: NWS.FTPMail.OPS@noaa.gov\nSubject: fz\n\nopen\ncd data\ncd raw\ncd fz\n'));
});

test('rejects unsafe paths and names', () => {
  assert.throws(() => M.buildEmails([{ dir: 'data/../etc', file: 'x.txt' }]));
  assert.throws(() => M.buildEmails([{ dir: 'data/raw fz', file: 'x.txt' }]));
  assert.throws(() => M.buildEmails([{ dir: 'data/raw', file: ' x.txt' }]));
  assert.throws(() => M.buildEmails([{ dir: 'data/raw', file: 'a/b.txt' }]));
  assert.deepEqual(M.buildEmails([]), []);
});

test('lintBody catches chained cd and whitespace', () => {
  assert.ok(M.lintBody('open\ncd data/forecasts\nget a.txt\nquit').some((p) => /chained/.test(p)));
  assert.ok(M.lintBody('open\ncd data \nget a.txt\nquit').some((p) => /whitespace/.test(p)));
  assert.ok(M.lintBody('open\r\nquit').length > 0);
});

test('marine zone files: one cd per level, subject from zone ids', () => {
  const emails = M.buildEmails([
    { dir: 'data/forecasts/marine/coastal/am', file: 'amz651.txt' },
    { dir: 'data/forecasts/marine/coastal/am', file: 'amz671.txt' },
  ]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].subject, 'amz651 amz671');
  assert.equal(emails[0].body,
    'open\ncd data\ncd forecasts\ncd marine\ncd coastal\ncd am\nget amz651.txt\nget amz671.txt\nquit');
  assertClean(emails);
});

// Every request the built page can produce must lint clean and point at a verified file.
test('built catalog: every offered item produces a clean email', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'zone-mailer.html'), 'utf8');
  const m = /var ZM_DATA=(\{.*?\});<\/script>/s.exec(html);
  assert.ok(m, 'ZM_DATA found in dist html');
  const data = JSON.parse(m[1]);
  // Every product item, plus every land zone that has its own file, must make a clean email.
  const reqs = Object.values(data.items).map((it) => ({ dir: it.dir, file: it.file }));
  for (const row of data.land.z) {
    if (row[5] !== '') continue;                  // '' = own zone file verified fresh
    const st = row[0].slice(0, 2).toLowerCase();
    reqs.push({ dir: 'data/forecasts/zone/' + st, file: st + 'z' + row[0].slice(3) + '.txt' });
  }
  for (const row of data.marine.z) {
    if (row[7]) reqs.push({ dir: 'data/forecasts/marine/' + row[7], file: row[0].toLowerCase() + '.txt' });
  }
  assert.ok(reqs.length > 3000, 'national coverage');
  const emails = M.buildEmails(reqs);
  assertClean(emails);

  const land = Object.fromEntries(data.land.z.map((r) => [r[0], r]));
  const marine = Object.fromEntries(data.marine.z.map((r) => [r[0], r]));
  for (const u of ['FLZ071', 'FLZ072', 'FLZ172', 'WAZ315', 'HIZ001', 'PRZ001', 'MEZ001']) assert.ok(land[u], u + ' on map');
  assert.ok(Object.keys(land).filter((u) => u.startsWith('AKZ')).length > 100, 'Alaska zones on map');
  assert.equal(land.FLZ072[5], '', 'FLZ072 has its own zone file');
  // Marine zones select their own zone file; the office product that lists them in its
  // UGC headers is kept as the whole-area alternative.
  assert.equal(marine.AMZ671[5], 'AMZ671');
  assert.equal(marine.AMZ671[7], 'coastal/am');
  assert.ok(marine.AMZ671[6].split(' ').includes('CWF-MFL'), 'AMZ671 whole-area option is the Miami CWF');
  assert.equal(data.items['CWF-MFL'].file, 'fzus52.kmfl.cwf.mfl.txt');
  assert.equal(data.items['CWF-MFL'].dir, 'data/raw/fz');
  assert.equal(marine.LMZ740[7], 'near_shore/lm', 'Lake Michigan nearshore zone file');
  assert.ok(marine.LMZ740[6].split(' ').includes('NSH-LOT'), 'LMZ740 whole-area option is the Chicago NSH');
  assert.equal(marine.PKZ710[7], 'coastal/pk', 'Alaska zone file');
  assert.ok(data.marine.z.filter((r) => r[7]).length > 400, 'most marine zones have their own file');
  for (const id of ['AFD-MFL', 'ZFP-MFL', 'NHC-atlantic-outlook']) assert.ok(data.items[id], id);
  // Every offered product was modified within the freshness window, except NHC storm slots,
  // which keep the last storm's files by design.
  const built = new Date(data.built.replace(' UTC', 'Z').replace(' ', 'T'));
  for (const [id, it] of Object.entries(data.items)) {
    if (it.group === 'storm' || it.group === 'nhc') continue;
    const age = (built - new Date(it.mod.replace(' ', 'T') + 'Z')) / 864e5;
    assert.ok(age <= 30, id + ' is ' + age.toFixed(0) + ' days old');
  }
  assert.ok(!/\b(src|href)\s*=\s*["']?https?:/i.test(html), 'no external src/href');
  assert.ok(Buffer.byteLength(html) < 1400 * 1024, 'under 1.4 MB (national build)');
});
