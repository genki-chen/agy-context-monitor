'use strict';

const { contextSnapshot, compactGeneration, modelContexts, shortModelName, modelRole, hasContext } = require('./context');
const { estimateCost, modelKey } = require('./pricing');

const LOCAL_CACHE_WINDOW_MS = 5 * 60 * 1000;
const COST_NOTE = 'Antigravity 本地未持久化 cache_write_tokens。估算费用仅含输入、缓存读取与输出。';
const round = value => Number(value.toFixed(1));
const count = value => Number.isFinite(value) && value > 0 ? value : 0;

function hitPercent(input, cache) {
  const total = input + cache;
  return total > 0 ? round(cache / total * 100) : null;
}

function requestEvents(dbData, conversationId) {
  const generations = dbData?.generations ?? [];
  const executionModelEnum = generations.findLast(g => g.executionModelEnum)?.executionModelEnum;
  return generations.filter(g => g.modelName || g.error || g.requestId || g.outputTokens ||
    g.inputTokens || g.cacheReadTokens).map((generation, order) => {
    let start = Infinity;
    for (const index of generation.stepIndices ?? []) {
      const time = dbData.times?.get(index);
      const candidate = time?.createdMs ?? time?.startedMs;
      if (Number.isFinite(candidate) && candidate > 0) start = Math.min(start, candidate);
    }
    const timestampMs = Number.isFinite(start) ? start : null;
    const inputTokens = count(generation.inputTokens);
    const cacheReadTokens = count(generation.cacheReadTokens);
    const outputTokens = count(generation.outputTokens);
    const ttftMs = generation.ttftMs ?? null;
    const streamingMs = generation.streamingMs ?? null;
    const durationMs = Number.isFinite(ttftMs) && Number.isFinite(streamingMs) ? ttftMs + streamingMs : null;
    return {
      id: generation.requestId || [conversationId, generation.executionId, generation.index ?? order].join(':'),
      index: generation.index ?? order, conversationId, timestampMs, model: generation.modelName ?? '',
      role: modelRole(generation, executionModelEnum),
      inputTokens, cacheReadTokens, outputTokens, cacheHitPercent: hitPercent(inputTokens, cacheReadTokens),
      thinkingTokens: count(generation.thinkingTokens), responseTokens: count(generation.responseTokens),
      ttftMs, streamingMs, durationMs,
      tps: durationMs > 0 && outputTokens > 0 ? round(outputTokens * 1000 / durationMs) : null,
      error: generation.error || '', status: generation.error ? 'error' : outputTokens ? 'success' : 'recorded',
      retries: count(generation.retries), retryErrors: generation.retryErrors ?? [],
    };
  });
}

function compareRequestOrder(a, b) {
  return a.timestampMs - b.timestampMs || (a.index ?? 0) - (b.index ?? 0);
}

function cacheObservation(requests = [], now = Date.now()) {
  let latest;
  for (const request of requests) {
    if (request.error || request.status === 'error' || !Number.isFinite(request.timestampMs) ||
        request.timestampMs <= 0 || request.timestampMs > now ||
        !(count(request.inputTokens) + count(request.cacheReadTokens))) continue;
    if (!latest || compareRequestOrder(request, latest) >= 0) latest = request;
  }
  if (!latest) return null;
  const assumedWindowMs = /gemini|claude|orchestrator/i.test(latest.model)
    ? LOCAL_CACHE_WINDOW_MS : null;
  const ageMs = now - latest.timestampMs;
  return {
    model: latest.model, lastRequestAtMs: latest.timestampMs, ageMs,
    inputTokens: count(latest.inputTokens), cacheReadTokens: count(latest.cacheReadTokens),
    hitPercent: hitPercent(count(latest.inputTokens), count(latest.cacheReadTokens)),
    assumedWindowMs, remainingMs: assumedWindowMs == null ? null : Math.max(0, assumedWindowMs - ageMs),
    estimated: true, serverExpiresAtMs: null,
  };
}

function anomalyModel(request) {
  const raw = String(request.model ?? '');
  const key = /orchestrator/i.test(raw)
    ? modelKey(raw.replace(/\(([^)]+)\)/g, ' $1')) : modelKey(raw);
  return JSON.stringify([request.conversationId, request.role ?? '',
    key.replace(/[-_](?:low|medium|high|xhigh|extra-high|max|minimal|thinking)$/, '')]);
}

function annotateCacheAnomalies(requests = [], {
  maxGapMs = 180000, minPrevCache = 4000, minPrevHit = 50,
  minCurInput = 4000, minMissedInput = 16000, minKeepRatio = 0.6,
} = {}) {
  const ordered = requests.filter(r => r?.conversationId && r.model && !r.error &&
    r.status !== 'error' && Number.isFinite(r.timestampMs) && r.timestampMs > 0)
    .sort(compareRequestOrder);
  const hasCache = new Set(ordered.filter(r => r.cacheReadTokens > 0).map(anomalyModel));
  const previousByModel = new Map();
  const anomalies = new Map();
  for (const request of ordered) {
    const key = anomalyModel(request);
    const prev = previousByModel.get(key);
    const cache = count(request.cacheReadTokens);
    const input = count(request.inputTokens);
    const totalIn = input + cache;
    const hit = hitPercent(input, cache);
    const gapMs = prev ? request.timestampMs - prev.timestampMs : Infinity;
    let kind;
    if (prev && gapMs <= maxGapMs && totalIn >= minCurInput && totalIn >= prev.totalIn * minKeepRatio) {
      if (prev.cache >= minPrevCache && prev.hit >= minPrevHit) {
        if (cache === 0) kind = 'cleared';
        else if (prev.hit - hit >= 40 && hit < 20 && cache < prev.cache / 2) kind = 'dropped';
      } else if (cache === 0 && hasCache.has(key) && (prev.anomalous || prev.totalIn >= minMissedInput)) {
        kind = 'missed';
      }
    }
    if (kind) anomalies.set(request.id, {
      kind, gapMs, prevHit: prev.hit, curHit: hit, prevCache: prev.cache, curCache: cache, prevTotalIn: prev.totalIn,
    });
    if (totalIn >= 2000) {
      previousByModel.set(key, { timestampMs: request.timestampMs, cache, hit, totalIn, anomalous: Boolean(kind) });
    }
  }
  return anomalies;
}

function average(requests, key) {
  const values = requests.map(request => request[key]).filter(value => Number.isFinite(value) && value >= 0);
  return values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
}

function buildSessionReport(dbData, meta = {}, now = Date.now()) {
  const generations = dbData?.generations ?? [];
  const checkpoints = dbData?.checkpoints ?? [];
  const checkpointSteps = dbData?.checkpointSteps ?? checkpoints.map(checkpoint => checkpoint.stepIndex);
  const latestGeneration = generations.findLast(hasContext);
  const projected = compactGeneration(latestGeneration, generations, checkpoints.length ? checkpoints : checkpointSteps);
  const models = modelContexts(generations, checkpointSteps, checkpoints);
  const requests = requestEvents(dbData, meta.conversationId);
  const anomalies = annotateCacheAnomalies(requests);
  const costs = requests.map(request => estimateCost(request, undefined, now));
  const cumulativeCache = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  for (const request of requests) {
    cumulativeCache.inputTokens += request.inputTokens;
    cumulativeCache.cacheReadTokens += request.cacheReadTokens;
    cumulativeCache.outputTokens += request.outputTokens;
  }
  cumulativeCache.totalTokens = cumulativeCache.inputTokens + cumulativeCache.cacheReadTokens +
    cumulativeCache.outputTokens;
  cumulativeCache.hitPercent = hitPercent(cumulativeCache.inputTokens, cumulativeCache.cacheReadTokens);
  const successful = requests.filter(request => !request.error);
  const latest = successful.at(-1);
  const priced = costs.filter(Number.isFinite);
  return {
    session: { ...meta, source: dbData?.source ?? meta.source ?? null },
    model: projected?.modelName || requests.at(-1)?.model || '',
    shortModel: shortModelName(projected?.modelName || requests.at(-1)?.model),
    context: projected ? contextSnapshot(projected) : null,
    modelContexts: models,
    latestCache: cacheObservation(requests, now),
    cumulativeCache,
    performance: {
      latestTtftMs: latest?.ttftMs ?? null, averageTtftMs: average(successful, 'ttftMs'),
      latestTps: latest?.tps ?? null, averageTps: average(successful, 'tps'),
      requestCount: requests.length, errorCount: requests.length - successful.length,
      compactionCount: models.compactions,
    },
    estimatedCostUsd: priced.length ? priced.reduce((sum, cost) => sum + cost, 0) : requests.length ? null : 0,
    pricedRequestCount: priced.length,
    costNote: COST_NOTE,
    recentRequests: requests.slice(-25).map((request, index, recent) => ({
      ...request, estimatedCostUsd: costs[requests.length - recent.length + index],
      cacheAnomaly: anomalies.get(request.id) ?? null,
    })).reverse(),
  };
}

module.exports = { requestEvents, cacheObservation, annotateCacheAnomalies, buildSessionReport };
