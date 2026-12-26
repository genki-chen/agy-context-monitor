'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readConversationDb } = require('../src/core/database');
const { requestEvents, cacheObservation, annotateCacheAnomalies, compactionHint, buildSessionReport } = require('../src/core/metrics');
const { estimateCost } = require('../src/core/pricing');
const { tempData } = require('./fixtures');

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
  assert.equal(estimateCost({ ...request, model: 'Gemini Neon (High)' }), 18.15);
  assert.equal(estimateCost({ ...request, model: 'Gemini 4 Carbon' }), 12.1);
  assert.equal(estimateCost({ ...request, model: 'Gemini Carbon (Medium)' }), 12.1);
  assert.equal(estimateCost({ ...request, model: 'Gemini 4 Carbon', timestampMs: Date.UTC(2026, 11, 1) }), 24.2);
  assert.equal(estimateCost({ ...request, model: 'Gemini Carbon (High)', timestampMs: Date.UTC(2026, 11, 1) }), 24.2);
  assert.equal(estimateCost({ ...request, model: 'Gemini Hydrogen (Low)' }), 9.075);
  assert.equal(estimateCost({ ...request, model: 'Gemini Helium (High)' }), 9.075);
  assert.equal(estimateCost({ ...request, model: 'Orchestrator (Gemini Helium)' }), 9.075);
  assert.equal(estimateCost({ ...request, model: 'Orchestrator (Neon)' }), 18.15);
  assert.equal(estimateCost({ ...request, model: 'Claude Opus 5.5 (Thinking)' }), 24.2);
  assert.equal(estimateCost({ ...request, model: 'Orchestrator', role: 'execution' }), 9.075);
  assert.equal(estimateCost({ ...request, model: 'Gemini Neon (High)' },
    [{ model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 }]), 18.15);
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

test('charges a trailing SQLite checkpoint once and preserves the compacted context', t => {
  const data = tempData(t);
  const db = data.conversation('compact');
  const now = Date.UTC(2026, 11, 2, 5, 35);
  const at = Date.UTC(2026, 11, 2, 5, 34, 16, 771);
  db.addGeneration(34, { step: 146, at: at - 49000, model: 'Gemini 4 Hydrogen (Low)', modelEnum: 1527 });
  db.addCheckpoint(148, 1990, {
    at, modelEnum: 1527, input: 4066, cache: 150159, output: 2021, thinking: 31, durationMs: 12776,
  });
  const { checkpointRequests, ...baseline } = readConversationDb(data.directory, 'compact');
  assert.equal(baseline.status, 'ok');
  assert.equal(baseline.generations.length, 1);
  assert.deepEqual(baseline.checkpoints, [{ stepIndex: 148, summaryTokens: 1990 }]);
  const meta = { conversationId: 'compact' };
  const before = buildSessionReport(baseline, meta, now);
  const after = buildSessionReport({ ...baseline, checkpointRequests }, meta, now);
  const [latest, previous] = after.recentRequests;

  assert.equal(latest.stepIndex, 148);
  assert.equal(latest.timestampMs, at);
  assert.equal(latest.role, 'compact');
  assert.equal(latest.model, 'Gemini 4 Hydrogen (Low)');
  assert.equal(latest.status, 'success');
  assert.deepEqual([latest.inputTokens, latest.cacheReadTokens, latest.outputTokens,
    latest.thinkingTokens, latest.responseTokens], [4066, 150159, 2021, 31, 1990]);
  assert.deepEqual([latest.ttftMs, latest.streamingMs, latest.durationMs, latest.tps], [null, null, 12776, 158.2]);
  assert.equal(previous.index, 34);
  assert.equal(latest.estimatedCostUsd, 0.032518425);
  assert.equal(after.estimatedCostUsd, before.estimatedCostUsd + latest.estimatedCostUsd);
  assert.equal(after.pricedRequestCount, 2);
  assert.equal(after.performance.requestCount, 2);
  assert.equal(after.performance.latestTtftMs, 500);
  assert.equal(after.performance.latestTps, 158.2);
  assert.equal(after.latestCache.lastRequestAtMs, at);
  assert.deepEqual(after.cumulativeCache, {
    inputTokens: 10266, cacheReadTokens: 192159, outputTokens: 2221, totalTokens: 204646, hitPercent: 94.9,
  });
  assert.equal(after.context.source, 'compacted-estimate');
  assert.deepEqual(after.context, before.context);
  assert.deepEqual(after.modelContexts, before.modelContexts);
});

test('merges checkpoints by time and step, resolves model changes, and skips duplicate usage', () => {
  const dbData = {
    generations: [
      generation(100, 1000, 0, { stepIndices: [10], modelEnum: 77, providerRequestId: 'provider-100' }),
      generation(101, 1000, 0, { stepIndices: [20], modelEnum: 88, modelName: 'Gemini 4 Argon' }),
    ],
    times: new Map([[10, { createdMs: start }], [20, { createdMs: start + 2000 }]]),
    checkpointRequests: [
      { stepIndex: 11, inputTokens: 100, timestampMs: start + 1000 },
      { stepIndex: 15, outputTokens: 150, timestampMs: start + 2000, modelEnum: 88 },
      { stepIndex: 16, outputTokens: 150, timestampMs: start + 2500 },
      { stepIndex: 20, outputTokens: 200 },
      { stepIndex: 21, outputTokens: 200, providerRequestId: 'provider-100' },
      { stepIndex: 25, cacheReadTokens: 1000 },
    ],
  };
  const requests = requestEvents(dbData, 'conversation');
  assert.deepEqual(requests.map(request => request.index), [100, 11, 15, 101, 25, 16]);
  assert.deepEqual(requests.filter(request => request.role === 'compact').map(request => request.model),
    ['Gemini 4 Neon', 'Gemini 4 Argon', 'Gemini 4 Argon', 'Gemini 4 Neon']);
  assert.equal(requests.find(request => request.stepIndex === 25).timestampMs, null);
});

test('requestEvents uses providerRequestId as a stable cross-session id when available', () => {
  const dbData = {
    generations: [
      generation(1, 500, 0, { stepIndices: [1], requestId: '', providerRequestId: 'gen-provider-1' }),
      generation(2, 500, 0, { stepIndices: [2], requestId: '' }),
    ],
    checkpointRequests: [
      { stepIndex: 10, inputTokens: 100, outputTokens: 50, providerRequestId: 'ckpt-provider-1' },
      { stepIndex: 11, inputTokens: 100, outputTokens: 50 },
    ],
  };
  const requests = requestEvents(dbData, 'session-a');
  assert.deepEqual(requests.map(request => request.id), [
    'gen-provider-1',
    'session-a::2',
    'ckpt-provider-1',
    'session-a:compact:11',
  ]);
});

test('compactionHint compares 90% cached compaction with 3500 output tokens against 0% cold start', () => {
  const dec = Date.UTC(2026, 11, 4);
  const low = compactionHint(20000, { model: 'Gemini 4 Neon', timestampMs: dec }, { now: dec });
  assert.equal(low.shouldCompact, false);
  assert.equal(low.breakevenTokens, 20468);
  assert.equal(Number(low.coldStartCostUsd.toFixed(6)), 0.06);
  assert.equal(Number(low.compactCostUsd.toFixed(6)), 0.0612);

  const high = compactionHint(50000, { model: 'Gemini 4 Carbon', timestampMs: dec }, { now: dec });
  assert.equal(high.shouldCompact, true);
  assert.equal(Number(high.coldStartCostUsd.toFixed(6)), 0.2);
  assert.equal(Number(high.compactCostUsd.toFixed(6)), 0.099);
  assert.equal(Number(high.savingsUsd.toFixed(6)), 0.101);
  assert.equal(high.assumedCacheHitPercent, 90);
  assert.equal(high.assumedOutputTokens, 3500);

  const hydro = compactionHint(30000, { model: 'Gemini 4 Hydrogen', timestampMs: dec }, { now: dec });
  assert.equal(hydro.shouldCompact, true);
  assert.equal(Number(hydro.coldStartCostUsd.toFixed(6)), 0.045);
  assert.equal(Number(hydro.compactCostUsd.toFixed(6)), 0.032775);

  assert.equal(compactionHint(0, { model: 'Gemini 4 Neon', timestampMs: dec }, { now: dec }), null);
  assert.equal(compactionHint(50000, { model: 'Unknown', timestampMs: dec }, { now: dec }), null);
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
  const compacted = buildSessionReport({
    generations, checkpointRequests: [{ stepIndex: 30, outputTokens: 50 }],
  });
  assert.equal(compacted.recentRequests.length, 25);
  assert.equal(compacted.recentRequests[0].role, 'compact');
  assert.equal(compacted.recentRequests.at(-1).index, 6);
  assert.equal(compacted.performance.requestCount, 31);
});

test('buildSessionReport includes deduplicated subagent costs while keeping main context and requests isolated', () => {
  const now = Date.UTC(2026, 11, 20);
  const mainDb = {
    generations: [
      generation(0, 100000, 0, {
        modelName: 'Gemini Neon (High)', outputTokens: 1000, requestId: 'req-shared',
        context: { usedTokens: 32000, maxTokens: 512000, categories: [] },
      }),
    ],
    times: new Map([[0, { createdMs: now - 5000 }]]),
  };
  const workerA = {
    conversationId: 'worker-a',
    agentName: 'builder',
    dbData: {
      generations: [
        // Copied request from forked coordinator should not be double-counted.
        generation(0, 100000, 0, { modelName: 'Gemini Neon (High)', outputTokens: 1000, requestId: 'req-shared' }),
        generation(1, 100000, 0, {
          modelName: 'Gemini Helium (High)', outputTokens: 2000, requestId: 'req-worker-a',
          context: { usedTokens: 14000, maxTokens: 512000, categories: [] },
        }),
      ],
      times: new Map([[0, { createdMs: now - 5000 }], [1, { createdMs: now - 3000 }]]),
    },
  };
  const workerB = {
    conversationId: 'worker-b',
    agentName: 'verifier',
    dbData: {
      generations: [
        generation(0, 50000, 50000, { modelName: 'Gemini Neon (Medium)', outputTokens: 1000, requestId: 'req-worker-b' }),
      ],
      times: new Map([[0, { createdMs: now - 2000 }]]),
    },
  };

  const report = buildSessionReport(mainDb, { conversationId: 'main' }, now, { subagents: [workerA, workerB] });
  // Main: 0.1M * 3 + 0.001M * 15 = 0.315
  // Worker A (deduped): 0.1M * 1.5 + 0.002M * 7.5 = 0.165
  // Worker B: 0.05M * 3 + 0.05M * 0.15 + 0.001M * 15 = 0.1725
  assert.equal(report.context.usedTokens, 100000);
  assert.equal(report.performance.requestCount, 1);
  assert.equal(report.recentRequests.length, 1);
  assert.equal(report.pricedRequestCount, 3);
  assert.equal(Number(report.estimatedCostUsd.toFixed(4)), 0.6525);
  assert.deepEqual(
    {
      ...report.subagentCost,
      estimatedCostUsd: Number(report.subagentCost.estimatedCostUsd.toFixed(4)),
      mainEstimatedCostUsd: Number(report.subagentCost.mainEstimatedCostUsd.toFixed(4)),
    },
    {
      subagentCount: 2,
      requestCount: 2,
      pricedRequestCount: 2,
      estimatedCostUsd: 0.3375,
      mainEstimatedCostUsd: 0.315,
      mainPricedRequestCount: 1,
      totalRequestCount: 3,
    },
  );
});

test('recovers non-checkpoint step usage missing from gen_metadata without double-counting', t => {
  const data = tempData(t);
  const db = data.conversation('swarm-race');
  const now = Date.UTC(2026, 11, 25, 13, 30);
  const baseAt = Date.UTC(2026, 11, 25, 13, 15);
  db.addGeneration(0, {
    step: 40, at: baseAt, model: 'Gemini Carbon (Medium)', modelEnum: 1437,
    executionModelEnum: 0, input: 20000, cache: 150000, output: 1000,
    requestId: 'req-gen-0', providerRequestId: 'prid-gen-0',
  });
  // Same providerRequestId as gen[0]: must be deduplicated.
  db.addStepUsage(40, {
    stepType: 15, at: baseAt, modelEnum: 1437, input: 20000, cache: 150000, output: 1000,
    providerRequestId: 'prid-gen-0',
  });
  // Distinct providerRequestId overlapping gen[0]'s step range (e.g. concurrent daemon write).
  db.addStepUsage(42, {
    stepType: 132, at: baseAt + 15000, durationMs: 4000, modelEnum: 1437,
    input: 21000, cache: 150000, output: 1400, thinking: 200, response: 1200,
    providerRequestId: 'prid-step-42',
  });
  // Distinct providerRequestId between generations via nested field 28.2.
  db.addStepUsage(44, {
    stepType: 15, at: baseAt + 30000, modelEnum: 1437,
    input: 15000, cache: 170000, output: 800, providerRequestId: 'prid-step-44', nestedUsage: true,
  });
  // Duplicate providerRequestId on a subsequent step: must only be counted once.
  db.addStepUsage(45, {
    stepType: 15, at: baseAt + 31000, modelEnum: 1437,
    input: 15000, cache: 170000, output: 800, providerRequestId: 'prid-step-44',
  });
  // Non-checkpoint step without providerRequestId: ignored to prevent false double-counting.
  db.addStepUsage(46, {
    stepType: 15, at: baseAt + 32000, modelEnum: 1437,
    input: 5000, cache: 100000, output: 200,
  });

  const dbData = readConversationDb(data.directory, 'swarm-race');
  assert.equal(dbData.status, 'ok');
  assert.equal(dbData.checkpointRequests.length, 0);
  assert.equal(dbData.stepRequests.length, 4);

  const report = buildSessionReport(dbData, { conversationId: 'swarm-race' }, now);
  assert.equal(report.performance.requestCount, 3);
  assert.equal(report.performance.compactionCount, 0);
  assert.equal(report.performance.latestTtftMs, 500);
  assert.deepEqual(report.recentRequests.map(request => request.id), [
    'prid-step-44', 'prid-step-42', 'req-gen-0',
  ]);
  assert.deepEqual(report.recentRequests.map(request => request.role), ['', '', '']);
  assert.deepEqual(report.recentRequests.map(request => request.model), [
    'Gemini Carbon (Medium)', 'Gemini Carbon (Medium)', 'Gemini Carbon (Medium)',
  ]);
  assert.deepEqual(report.cumulativeCache, {
    inputTokens: 56000, cacheReadTokens: 470000, outputTokens: 3200, totalTokens: 529200, hitPercent: 89.4,
  });
  assert.equal(report.pricedRequestCount, 3);
  // Carbon Dec 2026: (56000*4 + 470000*0.2 + 3200*20) / 1e6 = 0.224 + 0.094 + 0.064 = 0.382
  assert.equal(Number(report.estimatedCostUsd.toFixed(6)), 0.382);
});
