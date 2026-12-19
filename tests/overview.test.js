'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const { modelIdentity, dateRange, collectAllRequests, buildOverviewReport } = require('../src/core/overview');
const { tempData } = require('./fixtures');

const now = +new Date(2026, 10, 18, 12, 30);
const day = 24 * 60 * 60 * 1000;
const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
const asUri = filename => pathToFileURL(filename).href;

test('normalizes model effort and keeps distinct Orchestrator variants', () => {
  assert.deepEqual(modelIdentity(' Gemini 4 Carbon (High) '), { id: 'gemini-4-carbon', effort: 'high' });
  assert.deepEqual(modelIdentity('Gemini 4 Carbon_extra-high'), { id: 'gemini-4-carbon', effort: 'xhigh' });
  assert.deepEqual(modelIdentity('Claude Opus 5.5-thinking'), { id: 'claude-opus-5-5', effort: 'thinking' });
  assert.deepEqual(modelIdentity('Orchestrator (Gemini 4 Argon (High))'), { id: 'gemini-pro-orchestrator-argon', effort: 'high' });
  assert.equal(modelIdentity('Orchestrator (Carbon)').id, modelIdentity('Orchestrator').id);
  assert.equal(modelIdentity('Orchestrator (Claude Opus 5.5) (Medium)').id, 'orchestrator-claude-opus-5-5');
  assert.equal(modelIdentity('orchestrator-hydrogen').id, 'gemini-pro-orchestrator-hydrogen');
  assert.deepEqual(modelIdentity('Gemini Helium (High)'), { id: 'gemini-helium', effort: 'high' });
  assert.deepEqual(modelIdentity('Gemini Neon (Medium)'), { id: 'gemini-neon', effort: 'medium' });
  assert.deepEqual(modelIdentity('Orchestrator (Gemini Neon)'), { id: 'gemini-pro-orchestrator-neon', effort: '' });
  assert.deepEqual(modelIdentity('Orchestrator (Gemini Helium (High))'), { id: 'gemini-pro-orchestrator-helium', effort: 'high' });
});

test('resolves all seven time presets in the host time zone', () => {
  assert.deepEqual(dateRange('all', now, now - 395 * day), { start: now - 395 * day, end: now });
  assert.deepEqual(dateRange('24h', now), { start: now - day, end: now });
  for (const [preset, date] of [['today', 18], ['week', 16], ['month', 1]]) {
    assert.deepEqual(dateRange(preset, now), { start: +new Date(2026, 10, date), end: now });
  }
  assert.deepEqual(dateRange('30d', now), { start: +new Date(2026, 9, 20), end: now });
  assert.deepEqual(dateRange('yesterday', now), { start: +new Date(2026, 10, 17), end: +new Date(2026, 10, 18) });
  const wednesday = +new Date(2026, 10, 11, 0, 0);
  const friday = +new Date(2026, 10, 13, 18, 0);
  assert.deepEqual(dateRange('custom', now, now - 30 * day, { startMs: wednesday, endMs: null }), { start: wednesday, end: now });
  assert.deepEqual(dateRange('custom', now, now - 30 * day, { startMs: wednesday, endMs: friday }), { start: wednesday, end: friday });
  assert.deepEqual(dateRange('custom', now, now - 30 * day, { startMs: null, endMs: friday }), { start: now - 30 * day, end: friday });
  assert.deepEqual(dateRange('custom', now, now - 30 * day, null), { start: now - 30 * day, end: now });
});

test('builds custom time range reports including open-ended and inverted ranges', t => {
  const data = tempData(t);
  const db = data.conversation('weekly-reset');
  const tue = +new Date(2026, 10, 17, 23, 30);
  const wedStart = +new Date(2026, 10, 18, 0, 0);
  const wedMorning = +new Date(2026, 10, 18, 9, 0);
  const wedNoon = +new Date(2026, 10, 18, 12, 0);
  db.addGeneration(1, { at: tue, requestId: 'before-reset', input: 1000, cache: 0, output: 100 });
  db.addGeneration(2, { at: wedMorning, requestId: 'after-reset-1', input: 500, cache: 500, output: 100 });
  db.addGeneration(3, { at: wedNoon, requestId: 'after-reset-2', input: 600, cache: 400, output: 200 });

  const openEnded = buildOverviewReport(data.directory, {
    preset: 'custom', now, customRange: { startMs: wedStart, endMs: null },
  });
  assert.equal(openEnded.preset, 'custom');
  assert.equal(openEnded.invalidRange, false);
  assert.deepEqual(openEnded.customRange, { startMs: wedStart, endMs: null });
  assert.equal(openEnded.requestCount, 2);
  assert.equal(openEnded.totalTokens, 2300);
  assert.equal(openEnded.heatmap.mode, 'slots');

  const bounded = buildOverviewReport(data.directory, {
    preset: 'custom', now, customRange: { startMs: wedStart, endMs: wedMorning },
  });
  assert.equal(bounded.requestCount, 1);
  assert.equal(bounded.totalTokens, 1100);

  const inverted = buildOverviewReport(data.directory, {
    preset: 'custom', now, customRange: { startMs: wedNoon, endMs: wedStart },
  });
  assert.equal(inverted.invalidRange, true);
  assert.equal(inverted.requestCount, 0);
  assert.equal(inverted.heatmap.cells.length, 371);
});

test('builds KPI, calendar and short-range heatmaps, per-model health, and weighted distribution', t => {
  const data = tempData(t);
  const db = data.conversation('main');
  db.addGeneration(1, { at: +new Date(2026, 10, 18), model: 'Gemini 4 Neon (Medium)', input: 900, cache: 100, output: 200 });
  db.addGeneration(2, { at: now, model: 'Gemini 4 Neon-high', input: 500, cache: 500, output: 0, error: 'failed' });
  db.addGeneration(3, { at: +new Date(2026, 10, 17, 16), model: 'Gemini 4 Argon', input: 650, cache: 0, output: 100 });
  db.addGeneration(4, { at: now - 400 * day, model: 'Unknown', input: 500, cache: 500, output: 0 });
  db.addGeneration(5, { at: now + day, input: 9, cache: 9 });
  db.addGeneration(6, { model: 'Gemini 4 Neon', input: 500, cache: 0, output: 100 });
  db.db.prepare('DELETE FROM steps WHERE idx = 6').run();

  const all = buildOverviewReport(data.directory, { now });
  assert.equal(all.requestCount, 5);
  assert.equal(all.successCount, 3);
  assert.equal(all.errorCount, 1);
  assert.equal(all.overallSuccessPercent, 75);
  assert.equal(all.totalTokens, 4550);
  assert.equal(all.inputTokens, 3050);
  assert.equal(all.outputTokens, 400);
  assert.equal(all.cacheReadTokens, 1100);
  assert.equal(all.cacheHitPercent, 26.5);
  assert.equal(all.pricedRequestCount, 4);
  assert(Math.abs(all.totalCostUsd - all.avgCostPerPricedRequest * 4) < 1e-12);
  assert.equal(all.points.length, 32);
  assert.equal(sum(all.points, 'requests'), 4);
  assert.equal(sum(all.points, 'tokens'), all.totalTokens - 600);
  assert.equal(all.heatmap.mode, 'calendar');
  assert.equal(all.heatmap.cells.length, 371);
  assert.equal(all.heatmap.ticks.length, 5);
  assert(all.heatmap.ticks.every(tick => /^\d\d\/\d\d$/.test(tick)));
  assert.equal(all.heatmap.cells[0].key, '2025-11-16');
  assert.equal(all.heatmap.cells.at(-1).key, '2026-11-21');
  assert.equal(sum(all.heatmap.cells, 'requests'), 3);
  const todayCell = all.heatmap.cells.find(cell => cell.key === '2026-11-18');
  assert.equal(todayCell.requests, 2);
  assert.equal(todayCell.tokens, 2200);
  assert(todayCell.cost > 0);
  const neon = all.healthTimeline[0];
  assert.equal(neon.id, 'gemini-4-neon');
  assert.equal(neon.successPercent, 66.7);
  assert.equal(neon.buckets.length, 32);
  assert.deepEqual(neon.buckets.at(-1), { total: 2, good: 1, errors: 1 });
  assert.equal(all.distribution[0].requests, 3);
  assert.equal(all.distribution[0].avgTps, 75);

  const recent = buildOverviewReport(data.directory, { preset: '24h', now });
  assert.equal(recent.heatmap.mode, 'slots');
  assert.equal(recent.heatmap.cells.length, 371);
  assert(recent.heatmap.ticks.every(tick => /^\d\d:\d\d$/.test(tick)));
  assert.equal(recent.requestCount, 3);
  assert.equal(recent.heatmap.cells.at(-1).requests, 1);
  assert.equal(sum(recent.points, 'tokens'), sum(recent.heatmap.cells, 'tokens'));
  const month = buildOverviewReport(data.directory, { preset: 'month', now });
  assert(month.heatmap.ticks.every(tick => /^\d\d\/\d\d$/.test(tick)));
  const yesterday = buildOverviewReport(data.directory, { preset: 'yesterday', now });
  assert.equal(yesterday.requestCount, 1);
  assert.equal(yesterday.healthTimeline[0].id, 'gemini-4-argon');
});

test('includes nested checkpoint usage in date and model rollups', t => {
  const data = tempData(t);
  const db = data.conversation('compact');
  db.addGeneration(1, { at: now - 2000, input: 500, cache: 500, output: 100, providerRequestId: 'provider-1' });
  db.addCheckpoint(2, 70, { at: now - 1000, input: 100, cache: 900, output: 80, nestedUsage: true });
  db.addCheckpoint(3, 50, { at: now });
  db.addCheckpoint(4, 80, { at: now, input: 500, cache: 500, output: 100, providerRequestId: 'provider-1' });
  db.close();

  const report = buildOverviewReport(data.directory, { preset: 'today', now });
  assert.equal(report.requestCount, 2);
  assert.equal(report.successCount, 2);
  assert.equal(report.pricedRequestCount, 2);
  assert.equal(report.totalTokens, 2180);
  assert.equal(report.cacheReadTokens, 1400);
  assert.equal(report.totalCostUsd, 0.00471);
  assert.equal(sum(report.heatmap.cells, 'requests'), 2);
  assert.equal(sum(report.points, 'tokens'), 2180);
  assert.deepEqual(report.distribution[0], {
    id: 'gemini-4-neon', tokens: 2180, requests: 2, cost: 0.00471, cacheHitPercent: 70, avgTps: 50,
  });
});

test('limits health to eight models and aggregates the remaining distribution by usage', t => {
  const data = tempData(t);
  const db = data.conversation('models');
  for (let i = 1; i <= 9; i++) {
    db.addGeneration(i, { at: now - i, model: 'Model ' + i, input: i * 100, cache: i * 25, output: i * 20 });
  }
  const report = buildOverviewReport(data.directory, { now });
  assert.equal(report.healthTimeline.length, 8);
  assert.equal(report.healthTimeline[0].id, 'model-9');
  assert.equal(report.healthTimeline.at(-1).id, 'model-2');
  assert.deepEqual(report.distribution.map(entry => entry.id),
    ['model-9', 'model-8', 'model-7', 'model-6', 'model-5', '__other__']);
  assert.deepEqual(report.distribution.at(-1),
    { id: '__other__', tokens: 1450, cost: null, requests: 4, cacheHitPercent: 20, avgTps: 25 });
  assert.equal(report.totalCostUsd, null);
  assert.equal(report.avgCostPerPricedRequest, null);
});

test('scopes explicit and related workspaces and inherits nested parent associations before deduplication', t => {
  const data = tempData(t);
  const workspace = path.join(data.directory, 'workspace');
  const parent = '9da370e8-7976-4cbb-a980-fddaeaf7c71a';
  const child = '5defdff3-2eb9-41b7-9a46-7267fa3e3f0f';
  const summary = data.summaries();
  summary.insert(parent, { workspaces: [asUri(path.join(workspace, 'subfolder'))] });
  summary.insert('grandchild', { parent: child });
  data.conversation(parent).addGeneration(1, { at: now - 5, requestId: 'parent' });
  const childDb = data.conversation(child);
  childDb.addParentReference(1, [6, parent]);
  childDb.addGeneration(1, { at: now - 4, requestId: 'child' });
  data.conversation('grandchild').addGeneration(1, { at: now - 3, requestId: 'grandchild' });
  data.conversation('exact', { uri: asUri(workspace) }).addGeneration(1, { at: now - 2, requestId: 'exact' });
  const unrelated = data.conversation('unrelated', { uri: asUri(workspace + '-other') });
  unrelated.addGeneration(1, { at: now - 1, requestId: 'unrelated' });
  unrelated.addGeneration(2, { at: now, requestId: 'child' });

  const all = collectAllRequests(data.directory);
  assert.deepEqual(all.map(event => event.id), ['child', 'unrelated', 'exact', 'grandchild', 'parent']);
  assert.equal(all[0].conversationId, 'unrelated');
  assert(all[0].estimatedCostUsd > 0);
  const options = { scope: 'workspace', workspaceFolders: [workspace] };
  const local = collectAllRequests(data.directory, options);
  assert.deepEqual(local.map(event => event.id), ['exact', 'grandchild', 'child', 'parent']);
  assert.equal(local[2].conversationId, child);
  assert.equal(buildOverviewReport(data.directory, { ...options, now }).requestCount, 4);
  assert.equal(buildOverviewReport(data.directory, { now }).requestCount, 5);
  assert.deepEqual(collectAllRequests(data.directory, { scope: 'workspace' }), []);
});

test('deduplicates copied compact checkpoints and generations without requestId across forked sessions', t => {
  const data = tempData(t);
  const parent = data.conversation('parent-session');
  const forked = data.conversation('forked-session');
  for (const db of [parent, forked]) {
    db.addGeneration(1, { at: now - 3000, requestId: 'shared-gen-1', input: 500, cache: 500, output: 100 });
    db.addGeneration(2, { at: now - 2500, requestId: '', providerRequestId: 'shared-gen-prov', input: 300, cache: 200, output: 50 });
    db.addCheckpoint(10, 80, { at: now - 2000, input: 100, cache: 900, output: 80, providerRequestId: 'shared-ckpt-1' });
  }
  forked.addCheckpoint(11, 60, { at: now - 1000, input: 200, cache: 800, output: 60, providerRequestId: 'fork-only-ckpt' });
  parent.close();
  forked.close();

  const report = buildOverviewReport(data.directory, { preset: 'today', now });
  assert.equal(report.requestCount, 4);
  assert.equal(report.totalTokens, 3790);
});

test('reuses stamped requests beyond the SQLite cache, updates changed WAL, and drops deleted databases', t => {
  const data = tempData(t);
  const conversations = Array.from({ length: 66 }, (_, i) => data.conversation('cache-' + i, { wal: true }));
  for (const [i, db] of conversations.entries()) {
    db.addGeneration(1, { at: now - i, requestId: 'initial-' + i });
    if (i > 0) db.close();
  }
  const original = DatabaseSync.prototype.prepare;
  let generationReads = 0;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('FROM gen_metadata')) generationReads++;
    return original.call(this, sql);
  });

  assert.equal(collectAllRequests(data.directory).length, 66);
  assert.equal(generationReads, 66);
  const idleWal = conversations[2].filename + '-wal';
  assert.equal(fs.existsSync(idleWal), false);
  fs.writeFileSync(idleWal, '');
  assert.equal(collectAllRequests(data.directory).length, 66);
  assert.equal(generationReads, 66);

  conversations[0].addGeneration(2, { at: now + 1, requestId: 'live' });
  fs.unlinkSync(conversations[1].filename);
  const updated = collectAllRequests(data.directory);
  assert.equal(updated.length, 66);
  assert.equal(updated[0].id, 'live');
  assert(!updated.some(event => event.id === 'initial-1'));
  assert.equal(generationReads, 67);
});
