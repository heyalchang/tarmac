// Helpers shared by the desktop (launchd.html) and mobile (mobile.html) dashboards.
// Served at /shared.js. Pages keep their own state and pass it in.
window.Tarmac = (() => {
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Strip the longest owned prefix (`<prefix>cron.` or `<prefix>`) from a label.
  function shortLabel(label, prefixes) {
    let match = '';
    for (const prefix of prefixes) {
      for (const candidate of [prefix + 'cron.', prefix]) {
        if (label.startsWith(candidate) && candidate.length > match.length) match = candidate;
      }
    }
    if (match) return label.slice(match.length);
    return label.replace(/^com\./, '').replace(/\./g, ' ');
  }

  function tildify(s, home) {
    return s && home && s.startsWith(home) ? '~' + s.slice(home.length) : s;
  }

  function fmtDur(s) {
    if (s == null) return '';
    if (s >= 3600) return `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m`;
    if (s >= 60) return `${Math.floor(s/60)}m ${s%60}s`;
    return `${s}s`;
  }

  // "Oct 14 4:52 PM"; sep inserts text after the day (mobile uses ", ").
  function fmtTime(ts, sep = ' ') {
    const d = new Date(ts);
    const h = d.getHours(), h12 = h % 12 || 12;
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${MONTHS[d.getMonth()]} ${d.getDate()}${sep}${h12}:${min} ${h >= 12 ? 'PM' : 'AM'}`;
  }

  return { esc, shortLabel, tildify, fmtDur, fmtTime, MONTHS };
})();
