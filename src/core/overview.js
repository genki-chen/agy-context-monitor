'use strict';

const path = require('node:path');
const { sqliteAvailable, databaseStamp, listConversationFiles, readConversationDb, readConversationSummaries } = require('./database');
const { workspaceUris, workspacePaths, matchWorkspace } = require('./session-tracker');
const { requestEvents } = require('./metrics');
const { estimateCost, modelKey } = require('./pricing');

const DAY_MS = 24 * 60 * 60 * 1000;
const POINTS = 32;
const HEAT_CELLS = 53 * 7;
const PRESETS = ['all', 'today', '24h', 'yesterday', 'week', 'month', '30d', 'custom'];
const directoryCache = new Map();

// Model families follow agy-max's dashboard conventions.
function modelIdentity(label = '') {
  const raw = String(label ?? '').trim();
  const effortSuffix = /(?:\s*\((low|medium|high|xhigh|extra[\s_-]+high|max|minimal|thinking)\)|[\s_-]+(low|medium|high|xhigh|extra[\s_-]+high|max|minimal|thinking))$/i;
  const match = raw.match(effortSuffix) ??
    raw.match(/\((low|medium|high|xhigh|extra[\s_-]+high|max|minimal|thinking)\)/i);
  const effort = (match?.[1] || match?.[2] || '').toLowerCase().replace(/^extra[\s_-]+high$/, 'xhigh');
  const stripped = raw.replace(effortSuffix, '').trim();
  const orchestrator = stripped.match(/^orchestrator(?:\s*\((.+)\)|[\s_-]+(.+))?$/i);
  if (orchestrator) {
    const tail = (orchestrator[1] || orchestrator[2] || '').replace(effortSuffix, '');
    const variant = modelKey(tail).replace(/_/g, '-');
    if (variant.includes('claude')) return { id: 'orchestrator-' + variant, effort };
    const gemini = variant.match(/^(?:gemini-?(?:4-?)?)?(helium|hydrogen|neon|carbon|argon)$/)?.[1] ?? variant;
    return { id: !gemini || gemini === 'carbon' ? 'gemini-pro-orchestrator' : 'gemini-pro-orchestrator-' + gemini, effort };
  }
  return { id: modelKey(stripped), effort };
}

function normalizeCustomRange(customRange) {
  if (!customRange || typeof customRange !== 'object') return null;
  const startMs = typeof customRange.startMs === 'number' && Number.isFinite(customRange.startMs) ? customRange.startMs : null;
  const endMs = typeof customRange.endMs === 'number' && Number.isFinite(customRange.endMs) ? customRange.endMs : null;
  return startMs == null && endMs == null ? null : { startMs, endMs };
}

function dateRange(preset = 'all', now = Date.now(), oldestTimestamp, customRange) {
  if (preset === 'custom') {
    const normalized = normalizeCustomRange(customRange);
    const end = normalized?.endMs ?? now;
    const start = normalized?.startMs ?? (Number.isFinite(oldestTimestamp) ? Math.min(oldestTimestamp, end) : 0);
    return { start, end };
  }
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (preset === 'all') return { start: Number.isFinite(oldestTimestamp) ? Math.min(oldestTimestamp, now) : 0, end: now };
  if (preset === '24h') return { start: now - DAY_MS, end: now };
  if (preset === 'yesterday') {
    const end = +start;
    start.setDate(start.getDate() - 1);
    return { start: +start, end };
  }
  if (preset === 'week') start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  if (preset === 'month') start.setDate(1);
  if (preset === '30d') start.setDate(start.getDate() - 29);
  return { start: +start, end: now };
}

function workspaceConversations(entries, summaries, folders) {
  const parents = new Map();
  const matched = new Set();
  for (const id of new Set([...entries.keys(), ...summaries.keys()])) {
    const summary = summaries.get(id);
    const entry = entries.get(id);
    const uris = workspaceUris(summary?.workspace_uris).filter(uri => typeof uri === 'string' && uri);
    if (!uris.length && entry?.workspaceUri) uris.push(entry.workspaceUri);
    if (matchWorkspace(uris, folders) !== 'none') matched.add(id);
    const parent = summary?.parent_conversation_id || entry?.parentConversationId;
    if (parent) {
      if (!parents.has(parent)) parents.set(parent, []);
      parents.get(parent).push(id);
    }
  }
  // Set iteration also visits newly added children, including nested subagents.
  for (const id of matched) {
    for (const child of parents.get(id) ?? []) matched.add(child);
  }
  return matched;
}

function scanRequests(appDataDir, { workspaceFolders = [], scope = 'all' } = {}) {
  const result = { requests: [], immutableWarning: false, readError: false };
  if (!sqliteAvailable) return { ...result, readError: true };

  const root = path.resolve(appDataDir);
  const folders = scope === 'workspace' ? workspacePaths(workspaceFolders) : [];
  if (scope === 'workspace' && !folders.length) return result;
  let names;
  try {
    names = listConversationFiles(root).sort();
  } catch (error) {
    directoryCache.delete(root);
    return { ...result, readError: !['ENOENT', 'ENOTDIR'].includes(error.code) };
  }

  const previous = directoryCache.get(root);
  const entries = new Map();
  for (const name of names) {
    const id = name.slice(0, -3);
    try {
      const stamp = databaseStamp(path.join(root, 'conversations', name));
      const cached = previous?.get(id);
      if (cached?.stamp === stamp) {
        entries.set(id, cached);
        continue;
      }
      const db = readConversationDb(root, id, { preferImmutableWhenIdle: true });
      if (db.status !== 'ok') {
        if (db.status !== 'missing') result.readError = true;
        continue;
      }
      entries.set(id, {
        stamp: db.stamp, immutable: db.immutable, workspaceUri: db.workspaceUri,
        parentConversationId: db.parentConversationId,
        events: requestEvents(db, id).map(event => ({ ...event, estimatedCostUsd: estimateCost(event) })),
      });
    } catch {
      result.readError = true;
    }
  }
  directoryCache.set(root, entries);

  let matched;
  if (scope === 'workspace') {
    const data = readConversationSummaries(root);
    result.immutableWarning = Boolean(data.immutable);
    if (!['ok', 'missing'].includes(data.status)) result.readError = true;
    const summaries = new Map((data.summaries ?? []).map(summary => [summary.conversation_id, summary]));
    matched = workspaceConversations(entries, summaries, folders);
  }
  const all = [];
  for (const [id, entry] of entries) {
    if (matched && !matched.has(id)) continue;
    result.immutableWarning ||= entry.immutable;
    for (const event of entry.events) all.push(event);
  }
  all.sort((a, b) => (b.timestampMs ?? -Infinity) - (a.timestampMs ?? -Infinity));
  const seen = new Set();
  for (const event of all) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    result.requests.push(event);
  }
  return result;
}

function collectAllRequests(appDataDir, options) {
  return scanRequests(appDataDir, options).requests;
}

const pad = value => String(value).padStart(2, '0');
const dayLabel = date => pad(date.getMonth() + 1) + '/' + pad(date.getDate());
const timeLabel = date => pad(date.getHours()) + ':' + pad(date.getMinutes());
const dayKey = date => date.getFullYear() + '-' + dayLabel(date).replace('/', '-');
const usage = () => ({ tokens: 0, requests: 0, cost: 0 });
const percent = (part, total) => total ? Number((part / total * 100).toFixed(1)) : null;

function slot(timestamp, range, length) {
  return Math.min(length - 1, Math.max(0, Math.floor((timestamp - range.start) /
    Math.max(1, range.end - range.start) * length)));
}

function heatmapGrid(preset, range) {
  const span = Math.max(0, range.end - range.start);
  if (preset === 'all' || span >= 365 * DAY_MS) {
    const start = new Date(range.end);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 364 - start.getDay());
    const byDay = new Map();
    const cells = Array.from({ length: HEAT_CELLS }, (_, index) => {
      const day = new Date(start);
      day.setDate(day.getDate() + index);
      const key = dayKey(day);
      const cell = { key, label: key, ...usage() };
      byDay.set(key, cell);
      return cell;
    });
    return {
      heatmap: { mode: 'calendar', cells, ticks: [0, 91, 182, 273, 370].map(i => cells[i].key.slice(5).replace('-', '/')) },
      cellFor: timestamp => byDay.get(dayKey(new Date(timestamp))),
    };
  }

  const step = span / HEAT_CELLS;
  const dateAt = index => new Date(range.start + index * step);
  const showTime = span <= 2 * DAY_MS;
  const cells = Array.from({ length: HEAT_CELLS }, (_, index) => {
    const start = dateAt(index);
    const end = dateAt(index + 1);
    const label = dayLabel(start) + ' ' + timeLabel(start) + ' – ' +
      (dayKey(start) === dayKey(end) ? '' : dayLabel(end) + ' ') + timeLabel(end);
    return { key: index, label, ...usage() };
  });
  const ticks = [0, 92, 185, 278, 370].map(i => (showTime ? timeLabel : dayLabel)(dateAt(i)));
  return { heatmap: { mode: 'slots', cells, ticks }, cellFor: timestamp => cells[slot(timestamp, range, HEAT_CELLS)] };
}

function addUsage(bucket, tokens, cost) {
  bucket.tokens += tokens;
  bucket.requests++;
  bucket.cost += cost ?? 0;
}

function modelTotals(id) {
  return {
    id, ...usage(), inputTokens: 0, cacheReadTokens: 0, priced: 0, output: 0, duration: 0,
    success: 0, errors: 0, buckets: Array.from({ length: POINTS }, () => ({ total: 0, good: 0, errors: 0 })),
  };
}

function distributionEntry(model) {
  return {
    id: model.id, tokens: model.tokens, requests: model.requests, cost: model.priced ? model.cost : null,
    cacheHitPercent: percent(model.cacheReadTokens, model.inputTokens + model.cacheReadTokens),
    avgTps: model.duration ? model.output * 1000 / model.duration : null,
  };
}

function distributionModels(models, limit = 5) {
  const active = models.filter(model => model.tokens > 0 || model.cost > 0);
  const result = active.slice(0, limit).map(distributionEntry);
  const rest = active.slice(limit);
  if (rest.length) {
    const other = { id: '__other__' };
    for (const key of ['tokens', 'cost', 'requests', 'priced', 'inputTokens', 'cacheReadTokens', 'output', 'duration']) {
      other[key] = rest.reduce((sum, model) => sum + model[key], 0);
    }
    result.push(distributionEntry(other));
  }
  return result;
}

function buildOverviewReport(appDataDir, { preset = 'all', scope = 'all', workspaceFolders = [], now = Date.now(), customRange } = {}) {
  const { requests, immutableWarning, readError } = scanRequests(appDataDir, { workspaceFolders, scope });
  const oldest = requests.findLast(request => Number.isFinite(request.timestampMs) && request.timestampMs <= now);
  const normalizedCustomRange = normalizeCustomRange(customRange);
  const range = dateRange(preset, now, oldest?.timestampMs, normalizedCustomRange);
  const invalidRange = preset === 'custom' && range.start > range.end;
  const points = Array.from({ length: POINTS }, usage);
  const { heatmap, cellFor } = heatmapGrid(preset, range);
  const models = new Map();
  const total = usage();
  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0;
  let successCount = 0, errorCount = 0, pricedRequestCount = 0;
  for (const request of requests) {
    const timestamp = request.timestampMs;
    if (Number.isFinite(timestamp)) {
      if (timestamp < range.start || timestamp > range.end ||
          (preset === 'yesterday' && timestamp === range.end)) continue;
    } else if (preset !== 'all') continue;

    const { id } = modelIdentity(request.model);
    if (!models.has(id)) models.set(id, modelTotals(id));
    const model = models.get(id);
    const tokens = request.inputTokens + request.cacheReadTokens + request.outputTokens;
    const cost = request.estimatedCostUsd;
    const good = Number(request.status === 'success');
    const error = Number(request.status === 'error');
    addUsage(total, tokens, cost);
    addUsage(model, tokens, cost);
    inputTokens += request.inputTokens;
    cacheReadTokens += request.cacheReadTokens;
    outputTokens += request.outputTokens;
    model.inputTokens += request.inputTokens;
    model.cacheReadTokens += request.cacheReadTokens;
    successCount += good;
    errorCount += error;
    model.success += good;
    model.errors += error;
    if (cost != null) {
      pricedRequestCount++;
      model.priced++;
    }
    if (request.durationMs > 0 && request.outputTokens > 0) {
      model.output += request.outputTokens;
      model.duration += request.durationMs;
    }
    if (Number.isFinite(timestamp)) {
      const index = slot(timestamp, range, POINTS);
      addUsage(points[index], tokens, cost);
      const cell = cellFor(timestamp);
      if (cell) addUsage(cell, tokens, cost);
      const bucket = model.buckets[index];
      bucket.total++;
      bucket.good += good;
      bucket.errors += error;
    }
  }

  const sorted = [...models.values()].sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
  return {
    preset, scope, range, customRange: normalizedCustomRange, invalidRange, immutableWarning, readError,
    requestCount: total.requests, successCount, errorCount, totalTokens: total.tokens,
    inputTokens, cacheReadTokens, outputTokens, cacheHitPercent: percent(cacheReadTokens, inputTokens + cacheReadTokens),
    totalCostUsd: pricedRequestCount || !total.requests ? total.cost : null, pricedRequestCount,
    avgCostPerPricedRequest: pricedRequestCount ? total.cost / pricedRequestCount : null,
    points, heatmap,
    healthTimeline: sorted.slice(0, 8).map(({ id, requests, success, errors, buckets }) => ({
      id, requests, success, errors, buckets, successPercent: percent(success, success + errors),
    })),
    overallSuccessPercent: percent(successCount, successCount + errorCount),
    distribution: distributionModels(sorted),
  };
}

module.exports = { PRESETS, modelIdentity, dateRange, collectAllRequests, buildOverviewReport };
