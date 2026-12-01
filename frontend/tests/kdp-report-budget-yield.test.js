import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { KdpTaskBudgetExpired } from '../src/lib/kdp/backgroundBudget.ts';
import { journalDeferredDays, acknowledgeDeferredDays } from '../src/lib/kdp/deferred.ts';

// Execute the importer's actual two report loops, including journal writes.
const source = readFileSync(new URL('../src/lib/kdp/importer.ts', import.meta.url), 'utf8');
const start = source.indexOf('    let totalDays = 0;');
const end = source.indexOf('    // planSync advances', start);
assert.ok(start > 0 && end > start);
const compiled = ts.transpileModule(`export async function run() {
  ${source.slice(start, end)}
  return { totalDays, deferred, lastSoftError, budgetDeferred };
}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

async function capture({ deferredOnly = false, fail = new KdpTaskBudgetExpired() } = {}) {
  const days = ['2026-12-01', '2026-11-30', '2026-11-29', '2026-11-28'];
  const calls = [], saved = [], exports = {};
  let cloudReads = 0;
  const context = {
    exports, Error, Date, String, Set, Math, KdpTaskBudgetExpired,
    state: { lastSteadyAtMs: 0 }, deferred: deferredOnly ? days.slice() : [],
    wakeMode: 'recent', deadlineAtMs: Date.now() + 22_000, opts: {}, tz: 'UTC',
    today: days[0], yesterday: days[1], accountId: 'account-a', titlesJson: {}, marketplaceTargets: [],
    ONBOARDING_DAYS: 90, RATE_LIMIT_BACKOFF_MS: 2500,
    deferredDayLimitForWake: () => 14, canStartReportDay: () => true,
    planSync: () => ({ nextState: { lastSteadyAtMs: 0 }, continueSoon: false,
      due: !deferredOnly, ranges: deferredOnly ? [] : [{ kind: 'steady', from: days[0], to: days[3] }] }),
    eachYmd: () => days.slice(), orderDaysForWake: list => list.slice(),
    journalDeferredDays, acknowledgeDeferredDays,
    saveHelperDeferredDays: async list => saved.push(JSON.parse(JSON.stringify(list))),
    saveHelperSyncState: async () => {}, setKdpHelperRunning: () => {},
    cloudMissingDays: async () => { cloudReads++; return []; }, addDaysYmd: () => days[3],
    isRateLimited: () => false, sleep: async () => {},
    syncOneDay: async (_account, day) => {
      calls.push(day);
      if (day === days[2]) throw fail;
    },
  };
  vm.runInNewContext(compiled, context);
  return { result: await exports.run(), calls, saved, days, cloudReads };
}

for (const deferredOnly of [false, true]) {
  test(`budget expiry stops ${deferredOnly ? 'deferred' : 'planned'} reports and preserves every unacknowledged day`, async () => {
    const h = await capture({ deferredOnly });
    assert.deepEqual(h.calls, h.days.slice(0, 3));
    assert.equal(h.result.totalDays, 2);
    assert.deepEqual(Array.from(h.result.deferred).sort(), h.days.slice(2).sort());
    assert.deepEqual(h.saved.at(-1).sort(), h.days.slice(2).sort());
    assert.equal(h.result.budgetDeferred, true);
    assert.equal(h.result.lastSoftError, null);
    if (!deferredOnly) assert.equal(h.cloudReads, 0);
  });
}

test('a real network failure remains visible while other days can complete', async () => {
  const h = await capture({ fail: new Error('Network request failed') });
  assert.deepEqual(h.calls, h.days);
  assert.equal(h.result.totalDays, 3);
  assert.deepEqual(Array.from(h.result.deferred), [h.days[2]]);
  assert.equal(h.result.budgetDeferred, false);
  assert.equal(h.result.lastSoftError, 'Network request failed');
});
