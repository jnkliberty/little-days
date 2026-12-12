/* Pure shared care-record math and validation used across charts, forecasts, reports, sleep guides, crying, timelapse, and alerts.
   Plain JS, no DOM, no network, no clock of its own: sets globalThis.LittleDaysCareMath so browser scripts and Node modules share one copy.
   Time is in minutes on the axis of S.entries: minute 0 is today at midnight (local), a day is 1440. */
globalThis.LittleDaysCareMath = (() => {
  const DAY = 1440, WINDOW = 7 * DAY, DAY_FROM = 7 * 60, NIGHT_FROM = 19 * 60;
  const finite = Number.isFinite;
  function quantile(sorted, p) {
    const index = (sorted.length - 1) * p, lower = Math.floor(index);
    return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
  }
  const partOf = minute => { const m = ((minute % DAY) + DAY) % DAY; return m >= DAY_FROM && m < NIGHT_FROM ? 'day' : 'night'; };
  const sleepEnd = entry => finite(entry.tEnd) ? entry.tEnd : entry.t + entry.dur;

  function feedSessions(entries, now = Infinity) {
    const sessions = new Map();
    entries.forEach((entry, index) => {
      if (!entry || (entry.type !== 'feed' && entry.type !== 'bottle') || !finite(entry.t) || entry.t > now) return;
      const key = entry.sid ? `session:${entry.sid}` : entry.id != null ? `entry:${entry.id}` : `row:${index}`;
      if (!sessions.has(key)) sessions.set(key, []);
      sessions.get(key).push(entry);
    });
    return [...sessions.values()];
  }

  function feedPoints(entries, now) {
    return feedSessions(entries, now).map(parts => {
      const start = Math.min(...parts.map(p => p.t)), bottles = parts.filter(p => p.type === 'bottle');
      // A bottle with a unit that is not ml (the server says 'unknown' when it cannot tell) stays a feed; only its amount is left out.
      const ml = bottles.reduce((sum, p) => sum + (finite(p.ml) && p.ml > 0 && (p.unit === undefined || p.unit === 'ml') ? p.ml : 0), 0);
      const kind = bottles.length === 0 ? 'breast' : bottles.length === parts.length ? 'bottle' : 'mixed';
      return {start, end: start, kind, ml: ml > 0 ? ml : null};
    }).sort((a, b) => a.start - b.start);
  }

  function sleepPoints(entries, now) {
    return entries
      .filter(e => e && e.type === 'sleep' && !e.live && finite(e.t) && finite(e.dur) && e.dur > 0 && sleepEnd(e) <= now)
      .map(e => ({start: e.t, end: sleepEnd(e)})).sort((a, b) => a.start - b.start);
  }

  // The gaps (minutes) that end in `part` and have both records inside the 7 days. Feed: start to next start. Sleep: end to next start.
  function gapsOf(points, now, part) {
    const from = now - WINDOW, out = [];
    for (let i = 1; i < points.length; i++) {
      const before = points[i - 1], after = points[i], gap = after.start - before.end;
      if (before.start >= from && gap > 0 && partOf(after.start) === part) out.push(gap);
    }
    return out;
  }

  const isoOf = ms => new Date(ms).toISOString().slice(0, 10);
  const dayMs = iso => /^\d{4}-\d{2}-\d{2}$/.test(String(iso)) ? Date.parse(`${iso}T00:00:00Z`) : NaN;
  function missingDays(held, todayISO) {
    const today = dayMs(todayISO), out = [];
    if (!finite(today)) return out;
    for (let back = 7; back >= 2; back--) { const day = isoOf(today - back * DAY * 60000); if (!held || !held.has(day)) out.push(day); }
    return out;
  }
  const isComplete = (held, todayISO) => finite(dayMs(todayISO)) && missingDays(held, todayISO).length === 0;
  function ageDaysOf(birthISO, todayISO) {
    const days = Math.round((dayMs(todayISO) - dayMs(birthISO)) / (DAY * 60000));
    return finite(days) && days >= 0 ? days : null;
  }

  function validMedNext(val) {
    if (val == null || String(val).trim() === '') return true;
    const n = Number(String(val).trim().replace(',', '.'));
    return finite(n) && n >= 0.1 && n <= 168;
  }

  function parseMedNext(val) {
    if (val == null || String(val).trim() === '') return null;
    const n = Number(String(val).trim().replace(',', '.'));
    return finite(n) && n >= 0.1 && n <= 168 ? n : null;
  }

  return {DAY, WINDOW, DAY_FROM, NIGHT_FROM, quantile, partOf, sleepEnd, feedSessions, feedPoints, sleepPoints, gapsOf, missingDays, isComplete, ageDaysOf, validMedNext, parseMedNext};
})();
