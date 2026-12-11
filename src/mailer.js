/*
 * mailer.js - pure NWS FTPmail request generator.
 *
 * No DOM, no I/O, no globals touched except the UMD export below, so the same
 * file is inlined into dist/zone-mailer.html, required by the Node tests, and
 * can be reused by a future Winlink Express HTML form (see STAGE2.md).
 *
 * Input:  an ordered list of requests { dir: "data/forecasts/zone/fl", file: "flz072.txt" }
 * Output: one email per directory: { to, subject, dir, files, body }
 *
 * FTPmail rules enforced here:
 *   - body lines are exactly: open / cd <one level> ... / get <file> ... / quit
 *   - one `cd` per directory level (never "cd data/forecasts")
 *   - case is preserved exactly; no leading/trailing spaces; LF only; no trailing newline
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ZoneMailer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TO = 'NWS.FTPMail.OPS@noaa.gov';
  // A path segment or file name: letters, digits, dot, underscore, hyphen. No spaces, no slashes.
  var SAFE = /^[A-Za-z0-9_.-]+$/;

  function checkName(s, what) {
    if (typeof s !== 'string' || !SAFE.test(s) || s === '.' || s === '..') {
      throw new Error('Invalid ' + what + ': ' + JSON.stringify(s));
    }
    return s;
  }

  function splitDir(dir) {
    if (typeof dir !== 'string') throw new Error('dir must be a string');
    var parts = dir.split('/').filter(function (p) { return p.length > 0; });
    if (parts.length === 0) throw new Error('empty dir');
    parts.forEach(function (p) { checkName(p, 'directory segment'); });
    return parts;
  }

  /** Short subject for one email. "z72" style for land zone files, "amz671" for marine zone files, else the last dir segment. */
  function subjectFor(dirParts, files) {
    var n = dirParts.length;
    if (n >= 3 && dirParts[n - 3] === 'forecasts' && dirParts[n - 2] === 'zone') {
      var nums = files.map(function (f) {
        var m = /^[a-z]{2}z(\d{3})\.txt$/.exec(f);
        return m ? 'z' + parseInt(m[1], 10) : null;
      });
      if (nums.every(Boolean)) {
        return nums.length <= 3 ? nums.join(' ') : nums[0] + ' +' + (nums.length - 1);
      }
      return 'zones';
    }
    if (dirParts.indexOf('marine') !== -1 && files.every(function (f) { return /^[a-z]{3}\d{3}\.txt$/.test(f); })) {
      var ids = files.map(function (f) { return f.slice(0, 6); });   // amz671.txt -> amz671
      return ids.length <= 3 ? ids.join(' ') : ids[0] + ' +' + (ids.length - 1);
    }
    return dirParts[n - 1].replace(/_/g, '');
  }

  /** Body text for one directory and its files. */
  function bodyFor(dirParts, files) {
    var lines = ['open'];
    dirParts.forEach(function (p) { lines.push('cd ' + p); });
    files.forEach(function (f) { lines.push('get ' + f); });
    lines.push('quit');
    return lines.join('\n');
  }

  /**
   * Group requests by directory (first-seen order), de-duplicate files, and
   * return one email object per directory.
   */
  function buildEmails(requests) {
    if (!Array.isArray(requests)) throw new Error('requests must be an array');
    var order = [];
    var groups = {};
    requests.forEach(function (r) {
      var parts = splitDir(r.dir);
      var key = parts.join('/');
      checkName(r.file, 'file name');
      if (!groups[key]) { groups[key] = { parts: parts, files: [] }; order.push(key); }
      if (groups[key].files.indexOf(r.file) === -1) groups[key].files.push(r.file);
    });
    return order.map(function (key) {
      var g = groups[key];
      return {
        to: TO,
        subject: subjectFor(g.parts, g.files),
        dir: key,
        files: g.files.slice(),
        body: bodyFor(g.parts, g.files)
      };
    });
  }

  /** Plain-text rendering of one email, for "Copy" with headers. */
  function formatEmail(e) {
    return 'To: ' + e.to + '\nSubject: ' + e.subject + '\n\n' + e.body;
  }

  /** All emails, separated by a clear divider line, for "Copy all". */
  function formatAll(emails) {
    return emails.map(function (e, i) {
      return '=== Email ' + (i + 1) + ' of ' + emails.length + ' ===\n' + formatEmail(e);
    }).join('\n\n');
  }

  /** Returns a list of problems with a body (empty list = OK). Used by tests and the UI. */
  function lintBody(body) {
    var problems = [];
    if (/\r/.test(body)) problems.push('contains CR');
    var lines = body.split('\n');
    if (lines[0] !== 'open') problems.push('first line is not "open"');
    if (lines[lines.length - 1] !== 'quit') problems.push('last line is not "quit"');
    lines.forEach(function (l, i) {
      if (l !== l.trim()) problems.push('line ' + (i + 1) + ' has leading/trailing whitespace');
      if (l === '') problems.push('line ' + (i + 1) + ' is blank');
      if (/^cd /.test(l) && l.slice(3).indexOf('/') !== -1) problems.push('line ' + (i + 1) + ' is a chained cd');
      if (!/^(open|quit|cd [A-Za-z0-9_.-]+|get [A-Za-z0-9_.-]+)$/.test(l)) problems.push('line ' + (i + 1) + ' is not open/cd/get/quit');
    });
    return problems;
  }

  return {
    TO: TO,
    buildEmails: buildEmails,
    formatEmail: formatEmail,
    formatAll: formatAll,
    lintBody: lintBody,
    subjectFor: subjectFor
  };
});
