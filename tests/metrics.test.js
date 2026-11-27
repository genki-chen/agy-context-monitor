'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requestEvents, cacheObservation, annotateCacheAnomalies, buildSessionReport } = require('../src/core/metrics');
const { estimateCost } = require('../src/core/pricing');

const start = Date.UTC(2026, 10, 23);
const event = (id, ms, inputTokens, cacheReadTokens, extra = {}) => ({
  id, conversationId: 'conversation', model: 'Gemini 4 Neon', timestampMs: start + ms,
  inputTokens, cacheReadTokens, ...extra,
});
const generation = (index, inputTokens, cacheReadTokens, extra = {}) => ({
  index, modelName: 'Gemini 4 Neon', stepIndices: [index], inputTokens, cacheReadTokens,
  providerInputTokens: inputTokens + cacheReadTokens, outputTokens: 200, ttftMs: 500,
  streamingMs: 1500, ...extra,
});

test('requestEvents resolves the earliest step time and whole-request throughput', () => {
  const dbData = {
    generations: [
      generation(1, 1000, 9000, { stepIndices: [8, 2], requestId: 'upstream', modelEnum: 77 }),
      generation(2, 50, 0, { streamingMs: null, error: 'failed', executionModelEnum: 77 }),
    ],
    times: new Map([[2, { createdMs: start }], [8, { createdMs: start + 800 }]]),
  };
  const [first, second] = requestEvents(dbData, 'test-session');
  assert.equal(first.id, 'upstream');
  assert.equal(first.conversationId, 'test-session');
  assert.equal(first.role, 'execution');
  assert.equal(first.timestampMs, start);
  assert.equal(first.cacheHitPercent, 90);
  assert.equal(first.durationMs, 2000);
  assert.equal(first.tps, 100);
  assert.equal(second.status, 'error');
  assert.equal(second.durationMs, null);
  assert.equal(second.tps, null);
});

test('cacheObservation uses the latest valid request and labels the local window', () => {
  const requests = [
    event('bad', 95000, 0, 10000, { error: 'failed' }),
    event('later', 70000, 4000, 6000),
    event('old', 2000, 9000, 1000),
    event('future', 101000, 1000, 5000),
    event('no-usage', 98000, 0, 0),
  ];
  const observation = cacheObservation(requests, start + 100000);
  assert.equal(observation.hitPercent, 60);
  assert.equal(observation.assumedWindowMs, 300000);
  assert.equal(observation.remainingMs, 270000);
  assert.equal(observation.estimated, true);
  assert.equal(observation.serverExpiresAtMs, null);
  assert.equal(cacheObservation([requests[1]], start + 600000).remainingMs, 0);
  const other = cacheObservation([event('other', 15, 2, 8, { model: 'Other provider' })], start + 20);
  assert.equal(other.hitPercent, 80);
  assert.equal(other.assumedWindowMs, null);
  assert.equal(cacheObservation([requests[0]], start + 100000), null);
});

test('anomalies compare comparable requests within each session and model role', () => {
  const requests = [
    event('cached', 1000, 3000, 17000),
    event('error', 1500, 20000, 0, { status: 'error' }),
    event('foreign', 2000, 20000, 0, { conversationId: 'different' }),
    event('execution', 2500, 20000, 0, { role: 'execution' }),
    event('small', 3000, 1000, 0),
    event('drop', 3400, 18000, 2000, { model: 'Gemini 4 Neon (High)' }),
    event('miss', 4000, 20000, 0),
    event('cached-again', 5000, 3000, 17000),
    event('clear', 7000, 20000, 0),
    event('late', 190001, 20000, 0),
  ];
  const anomalies = annotateCacheAnomalies([...requests].reverse());
  assert.deepEqual([...anomalies].map(([id, value]) => [id, value.kind]),
    [['drop', 'dropped'], ['miss', 'missed'], ['clear', 'cleared']]);
  assert.equal(anomalies.get('clear').prevHit, 85);
  assert.equal(anomalies.get('drop').curHit, 10);
});

test('estimates offline prices by model, dated rate, and token breakdown', () => {
  const request = { model: 'Gemini 4 Neon (High)', inputTokens: 1000000, cacheReadTokens: 1000000,
    outputTokens: 1000000, timestampMs: start };
  assert.equal(estimateCost(request), 18.15);
  assert.equal(estimateCost({ ...request, model: 'Gemini 4 Carbon' }), 12.1);
  assert.equal(estimateCost({ ...request, model: 'Gemini 4 Carbon', timestampMs: Date.UTC(2026, 11, 1) }), 24.2);
  assert.equal(estimateCost({ ...request, model: 'Claude Opus 5.5 (Thinking)' }), 24.2);
  assert.equal(estimateCost({ ...request, model: 'Orchestrator', role: 'execution' }), 9.075);
  assert.equal(estimateCost({ ...request, model: 'Unknown' }), null);
});

test('report keeps cumulative usage separate from the compacted context projection', () => {
  const dbData = {
    generations: [
      generation(1, 3000, 17000),
      generation(2, 20000, 0, { ttftMs: 1000 }),
      generation(3, 0, 0, { error: 'provider error', outputTokens: 0 }),
    ],
    times: new Map([[1, { createdMs: start }], [2, { createdMs: start + 1000 }],
      [3, { createdMs: start + 2000 }]]),
    checkpoints: [{ stepIndex: 4, summaryTokens: 80 }],
    source: 'EDITOR',
  };
  const report = buildSessionReport(dbData, { conversationId: 'conversation' }, start + 5000);
  assert.equal(report.context.source, 'compacted-estimate');
  assert.equal(report.session.source, 'EDITOR');
  assert.deepEqual(report.cumulativeCache,
    { inputTokens: 23000, cacheReadTokens: 17000, outputTokens: 400, totalTokens: 40400, hitPercent: 42.5 });
  assert.equal(report.latestCache.hitPercent, 0);
  assert.deepEqual(report.performance, {
    latestTtftMs: 1000, averageTtftMs: 750, latestTps: 80, averageTps: 90,
    requestCount: 3, errorCount: 1, compactionCount: 1,
  });
  assert.equal(report.recentRequests[1].cacheAnomaly.kind, 'cleared');
  assert.match(report.costNote, /cache_write_tokens/);
  assert.equal(report.pricedRequestCount, 3);
  assert(report.estimatedCostUsd > 0);
});

test('report limits recent rows to 25 without dropping cumulative request counts', () => {
  const generations = Array.from({ length: 30 }, (_, index) =>
    generation(index, 1, 1, { modelName: 'Unknown' }));
  const report = buildSessionReport({ generations });
  assert.equal(report.recentRequests.length, 25);
  assert.equal(report.recentRequests[0].index, 29);
  assert.equal(report.recentRequests.at(-1).index, 5);
  assert.equal(report.performance.requestCount, 30);
  assert.equal(report.estimatedCostUsd, null);
});
