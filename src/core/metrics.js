'use strict';

const { contextSnapshot, compactGeneration, modelContexts, shortModelName, modelRole, hasContext } = require('./context');
const { estimateCost, resolveRate, modelKey } = require('./pricing');

const LOCAL_CACHE_WINDOW_MS = 5 * 60 * 1000;
const COMPACT_ASSUMED_CACHE_HIT_RATIO = 0.9;
const COMPACT_ASSUMED_OUTPUT_TOKENS = 3500;
const COST_NOTE = 'Antigravity 本地未持久化 cache_write_tokens。估算费用仅含输入、缓存读取与输出。';
const round = value => Number(value.toFixed(1));
const count = value => Number.isFinite(value) && value > 0 ? value : 0;

function hitPercent(input, cache) {
  const total = input + cache;
  return total > 0 ? round(cache / total * 100) : null;
}

function requestEvent(request, identity) {
  const inputTokens = count(request.inputTokens);
  const cacheReadTokens = count(request.cacheReadTokens);
  const outputTokens = count(request.outputTokens);
  const ttftMs = request.ttftMs ?? null;
  const streamingMs = request.streamingMs ?? null;
  const durationMs = request.durationMs ?? (Number.isFinite(ttftMs) && Number.isFinite(streamingMs)
    ? ttftMs + streamingMs : null);
  return {
    ...identity,
    inputTokens, cacheReadTokens, outputTokens, cacheHitPercent: hitPercent(inputTokens, cacheReadTokens),
    thinkingTokens: count(request.thinkingTokens), responseTokens: count(request.responseTokens),
    ttftMs, streamingMs, durationMs,
    tps: durationMs > 0 && outputTokens > 0 ? round(outputTokens * 1000 / durationMs) : null,
    error: request.error || '', status: request.error ? 'error' : outputTokens ? 'success' : 'recorded',
    retries: count(request.retries), retryErrors: request.retryErrors ?? [],
  };
}

function requestEvents(dbData, conversationId) {
  const generations = dbData?.generations ?? [];
  const executionModelEnum = generations.findLast(g => g.executionModelEnum)?.executionModelEnum;
  const entries = generations.filter(g => g.modelName || g.error || g.requestId || g.outputTokens ||
    g.inputTokens || g.cacheReadTokens).map((generation, order) => {
    let start = Infinity;
    let stepIndex = Infinity;
    for (const index of generation.stepIndices ?? []) {
      stepIndex = Math.min(stepIndex, index);
      const time = dbData.times?.get(index);
      const candidate = time?.createdMs ?? time?.startedMs;
      if (Number.isFinite(candidate) && candidate > 0) start = Math.min(start, candidate);
    }
    const index = generation.index ?? order;
    const event = requestEvent(generation, {
      id: generation.requestId || generation.providerRequestId || [conversationId, generation.executionId, index].join(':'),
      index, conversationId, timestampMs: Number.isFinite(start) ? start : null,
      model: generation.modelName ?? '', role: modelRole(generation, executionModelEnum),
    });
    return { generation, stepIndex: Number.isFinite(stepIndex) ? stepIndex : null, event };
  });
  const checkpoints = dbData?.checkpointRequests ?? [];
  const stepRequests = dbData?.stepRequests ?? [];
  if (!checkpoints.length && !stepRequests.length) return entries.map(entry => entry.event);

  const steps = new Set(entries.flatMap(({ generation }) => generation.stepIndices ?? []));
  const requestIds = new Set(entries.flatMap(({ generation }) =>
    [generation.requestId, generation.providerRequestId].filter(Boolean)));
  const resolveModel = (stepIndex, modelEnum) => {
    const matches = ({ generation }) => generation.modelName && (!modelEnum || generation.modelEnum === modelEnum);
    return entries.findLast(entry => entry.stepIndex != null && entry.stepIndex < stepIndex && matches(entry))
      ?? entries.find(matches)
      ?? (modelEnum
        ? entries.findLast(entry => entry.stepIndex != null && entry.stepIndex < stepIndex && entry.generation.modelName)
          ?? entries.find(({ generation }) => generation.modelName)
        : null);
  };
  const extraEntries = [];
  for (const checkpoint of checkpoints) {
    const { stepIndex, providerRequestId, modelEnum, timestampMs } = checkpoint;
    if (steps.has(stepIndex) || requestIds.has(providerRequestId)) continue;
    steps.add(stepIndex);
    if (providerRequestId) requestIds.add(providerRequestId);

    const modelEntry = resolveModel(stepIndex, modelEnum);
    extraEntries.push({ stepIndex, event: requestEvent(checkpoint, {
      id: providerRequestId || [conversationId, 'compact', stepIndex].join(':'),
      index: stepIndex, stepIndex, conversationId, timestampMs: timestampMs ?? null,
      model: checkpoint.modelName || modelEntry?.generation.modelName || '', role: 'compact',
    }) });
  }
  for (const stepRequest of stepRequests) {
    const { stepIndex, providerRequestId, modelEnum, timestampMs } = stepRequest;
    if (!providerRequestId || requestIds.has(providerRequestId)) continue;
    requestIds.add(providerRequestId);

    const modelEntry = resolveModel(stepIndex, modelEnum);
    extraEntries.push({ stepIndex, event: requestEvent(stepRequest, {
      id: providerRequestId,
      index: stepIndex, stepIndex, conversationId, timestampMs: timestampMs ?? null,
      model: stepRequest.modelName || modelEntry?.generation.modelName || '',
      role: modelRole({ modelEnum }, executionModelEnum),
    }) });
  }
  if (!extraEntries.length) return entries.map(entry => entry.event);

  const ordered = [...entries, ...extraEntries].sort((a, b) =>
    (a.stepIndex ?? a.event.index) - (b.stepIndex ?? b.event.index));
  // Untimed requests stay beside the preceding timed request in step order.
  let sortTime = 0;
  for (const entry of ordered) {
    sortTime = entry.event.timestampMs ?? sortTime;
    entry.sortTime = sortTime;
  }
  return ordered.sort((a, b) => a.sortTime - b.sortTime).map(entry => entry.event);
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

function compactionHint(contextTokens, request, {
  cacheHitRatio = COMPACT_ASSUMED_CACHE_HIT_RATIO,
  outputTokens = COMPACT_ASSUMED_OUTPUT_TOKENS,
  rates, now = Date.now(),
} = {}) {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return null;
  const rate = resolveRate(request, rates, now);
  if (!rate) return null;
  const coldStartCostUsd = (contextTokens * rate.input) / 1e6;
  const compactCostUsd = (
    contextTokens * (1 - cacheHitRatio) * rate.input +
    contextTokens * cacheHitRatio * rate.cache +
    outputTokens * rate.output
  ) / 1e6;
  if (!Number.isFinite(coldStartCostUsd) || !Number.isFinite(compactCostUsd)) return null;
  const savingsPerToken = cacheHitRatio * (rate.input - rate.cache);
  const breakevenTokens = savingsPerToken > 0 ? Math.ceil((outputTokens * rate.output) / savingsPerToken) : null;
  return {
    shouldCompact: compactCostUsd < coldStartCostUsd,
    contextTokens,
    compactCostUsd,
    coldStartCostUsd,
    savingsUsd: coldStartCostUsd - compactCostUsd,
    breakevenTokens,
    assumedCacheHitPercent: round(cacheHitRatio * 100),
    assumedOutputTokens: outputTokens,
  };
}

function buildSessionReport(dbData, meta = {}, now = Date.now(), { subagents = [] } = {}) {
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
  const latestTtft = successful.findLast(request => request.stepIndex == null || request.ttftMs != null);
  const latestTps = successful.findLast(request => request.stepIndex == null || request.tps != null);
  const priced = costs.filter(Number.isFinite);
  const mainPricedSum = priced.reduce((sum, cost) => sum + cost, 0);
  const mainEstimatedCostUsd = priced.length ? mainPricedSum : requests.length ? null : 0;
  let estimatedCostUsd = mainEstimatedCostUsd;
  let pricedRequestCount = priced.length;
  let subagentCost = null;
  if (Array.isArray(subagents) && subagents.length) {
    const seenIds = new Set(requests.map(request => request.id));
    let subRequestCount = 0;
    let subPricedCount = 0;
    let subCostSum = 0;
    for (const subagent of subagents) {
      const subRequests = requestEvents(subagent?.dbData, subagent?.conversationId);
      for (const request of subRequests) {
        if (seenIds.has(request.id)) continue;
        seenIds.add(request.id);
        subRequestCount++;
        const cost = estimateCost(request, undefined, now);
        if (Number.isFinite(cost)) {
          subPricedCount++;
          subCostSum += cost;
        }
      }
    }
    const subEstimatedCostUsd = subPricedCount ? subCostSum : subRequestCount ? null : 0;
    pricedRequestCount = priced.length + subPricedCount;
    const totalRequestCount = requests.length + subRequestCount;
    estimatedCostUsd = pricedRequestCount ? mainPricedSum + subCostSum : totalRequestCount ? null : 0;
    subagentCost = {
      subagentCount: subagents.length,
      requestCount: subRequestCount,
      pricedRequestCount: subPricedCount,
      estimatedCostUsd: subEstimatedCostUsd,
      mainEstimatedCostUsd,
      mainPricedRequestCount: priced.length,
      totalRequestCount,
    };
  }
  const context = projected ? contextSnapshot(projected) : null;
  const executionModelEnum = generations.findLast(g => g.executionModelEnum)?.executionModelEnum;
  const activeModel = projected?.modelName || requests.at(-1)?.model || '';
  const activeRole = projected ? modelRole(projected, executionModelEnum) : requests.at(-1)?.role || '';
  return {
    session: { ...meta, source: dbData?.source ?? meta.source ?? null },
    model: activeModel,
    shortModel: shortModelName(activeModel),
    context,
    compactionHint: compactionHint(context?.usedTokens, { model: activeModel, role: activeRole, timestampMs: now }, { now }),
    modelContexts: models,
    latestCache: cacheObservation(requests, now),
    cumulativeCache,
    performance: {
      latestTtftMs: latestTtft?.ttftMs ?? null, averageTtftMs: average(successful, 'ttftMs'),
      latestTps: latestTps?.tps ?? null, averageTps: average(successful, 'tps'),
      requestCount: requests.length, errorCount: requests.length - successful.length,
      compactionCount: models.compactions,
    },
    estimatedCostUsd,
    pricedRequestCount,
    subagentCost,
    costNote: COST_NOTE,
    recentRequests: requests.slice(-25).map((request, index, recent) => ({
      ...request, estimatedCostUsd: costs[requests.length - recent.length + index],
      cacheAnomaly: anomalies.get(request.id) ?? null,
    })).reverse(),
  };
}

module.exports = { requestEvents, cacheObservation, annotateCacheAnomalies, compactionHint, buildSessionReport };
