/* Dim theme choice, read before the first paint so a 3 AM load never flashes white.
   Auto follows the install's time zone (dim from 8 PM to 7 AM); On and Off override it. The choice stays in this browser only. */
// The time zone of the install. The server sends it with the session; until then the device's own zone stands in.
globalThis.LittleDaysZone = (() => {
  let zone = Intl.DateTimeFormat().resolvedOptions().timeZone, cache = {};
  const specs = {
    day: ['en-CA', {year: 'numeric', month: '2-digit', day: '2-digit'}],
    min: ['en-GB', {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}],
    hour: ['en-GB', {hour: '2-digit', hourCycle: 'h23'}],
    clock: ['en-CA', {year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}],
  };
  return {
    get: () => zone,
    set: next => { try { new Intl.DateTimeFormat('en-US', {timeZone: next}); zone = next; cache = {}; } catch (_) { /* Keep the last good zone. */ } },
    fmt: kind => cache[kind] || (cache[kind] = new Intl.DateTimeFormat(specs[kind][0], {timeZone: zone, ...specs[kind][1]})),
  };
})();

globalThis.LittleDaysTheme = (() => {
  const KEY = 'little-days-theme';
  // If the browser refuses storage (private mode, blocked cookies), the chosen mode stays in memory for this page.
  let memory = 'auto', storageBroken = false;
  const mode = () => {
    if (storageBroken) return memory;
    try { const v = localStorage.getItem(KEY); memory = v === 'on' || v === 'off' ? v : 'auto'; } catch (_) { storageBroken = true; }
    return memory;
  };
  const hour = () => +LittleDaysZone.fmt('hour').format(new Date());
  const dimHour = (h = hour()) => h >= 20 || h < 7;
  const dimOn = () => { const m = mode(); return m === 'on' || (m === 'auto' && dimHour()); };
  const set = m => {
    memory = m === 'on' || m === 'off' ? m : 'auto';
    try { if (memory === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, memory); } catch (_) { storageBroken = true; }
  };
  const apply = overrideColor => {
    const dim = dimOn();
    document.documentElement.dataset.theme = dim ? 'dim' : 'light';
    const color = overrideColor || (dim ? '#2a2623' : '#f0f0f2');
    const metas = typeof document.querySelectorAll === 'function' ? [...document.querySelectorAll('meta[name=theme-color]')] : [document.querySelector?.('meta[name=theme-color]')].filter(Boolean);
    metas.forEach(m => m.setAttribute('content', color));
    return dim;
  };
  apply();
  return {mode, dimHour, dimOn, set, apply};
})();
