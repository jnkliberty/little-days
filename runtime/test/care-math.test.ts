import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const load = (path: string, ctx: Record<string, unknown>) =>
  vm.runInNewContext(readFileSync(new URL(path, import.meta.url), 'utf8'), ctx);

// Failure case: forecast/reports/sleep-guides break when cry.js is not loaded, or shared math/med-next helpers drift.
test('care-math runs standalone without cry.js and powers forecast.js directly', () => {
  const ctx: Record<string, unknown> = { globalThis: null };
  ctx.globalThis = ctx;
  load('../web/care-math.js', ctx);
  load('../web/forecast.js', ctx);
  assert.equal((ctx as any).LittleDaysCryLog, undefined, 'cry.js must not be required');

  const math = (ctx as any).LittleDaysCareMath;
  assert.equal(math.partOf(7 * 60), 'day');
  assert.equal(math.partOf(19 * 60), 'night');
  assert.equal(math.ageDaysOf('2026-11-01', '2026-11-11'), 10);
  assert.equal(math.ageDaysOf('2026-11-12', '2026-11-11'), null);

  const held = new Set(['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08']);
  assert.equal(math.isComplete(held, '2026-11-10'), true);
  held.delete('2026-11-06');
  assert.deepEqual(Array.from(math.missingDays(held, '2026-11-10')), ['2026-11-06']);

  // Forecast executes end-to-end with only care-math.js loaded
  const entries = [];
  for (let d = -6; d <= 0; d++) {
    for (const m of [480, 660, 840]) entries.push({ id: `f-${d}-${m}`, type: 'feed', t: d * 1440 + m, dur: 15 });
  }
  const out = (ctx as any).LittleDaysForecast.forecast({ entries, now: 15 * 60, complete: true, feeds: true, sleep: false });
  assert.equal(out.feed.state, 'window');
  assert.equal(out.feed.from, 840 + 180);
});

// Failure case: medicine next-dose validation accepts out-of-range values (<0.1 or >168) or rejects locale comma decimals or blank values.
test('care-math validates and parses medicine next-dose hours independently of alerts-ui.js', () => {
  const ctx: Record<string, unknown> = { globalThis: null };
  ctx.globalThis = ctx;
  load('../web/care-math.js', ctx);
  const { validMedNext, parseMedNext } = (ctx as any).LittleDaysCareMath;

  assert.equal(validMedNext(''), true);
  assert.equal(validMedNext(null), true);
  assert.equal(parseMedNext(''), null);
  assert.equal(validMedNext('0.1'), true);
  assert.equal(parseMedNext('0,5'), 0.5);
  assert.equal(validMedNext('168'), true);
  assert.equal(parseMedNext('4'), 4);
  assert.equal(validMedNext('0.05'), false);
  assert.equal(parseMedNext('0.05'), null);
  assert.equal(validMedNext('168.1'), false);
  assert.equal(validMedNext('abc'), false);
});
