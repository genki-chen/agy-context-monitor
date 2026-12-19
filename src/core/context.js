'use strict';

// Context accounting adapted from agy-max. See THIRD_PARTY_NOTICES.md.
const positive = value => Number.isFinite(value) && value > 0;
const tokens = value => positive(value) ? Math.round(value) : 0;
const percent = (used, max) => max ? Number((used / max * 100).toFixed(1)) : null;

function categoryKind(label) {
  if (/skills?/i.test(label)) return 'skills';
  if (/system/i.test(label)) return 'system';
  if (/tool/i.test(label)) return 'tools';
  if (/messages?/i.test(label)) return 'messages';
  return 'input';
}

function categoryGroups(categories) {
  return categories.flatMap(group => {
    const kind = categoryKind(group.label);
    const skills = kind === 'system'
      ? Math.min(tokens(group.tokens), (group.children ?? [])
        .filter(child => /^skills?$/i.test(child.label.trim()))
        .reduce((sum, child) => sum + tokens(child.tokens), 0))
      : 0;
    const main = { ...group, kind, tokens: tokens(group.tokens) - skills };
    return skills ? [main, { key: 'skills', kind: 'skills', label: 'Skills', tokens: skills }] : [main];
  }).filter(group => group.tokens > 0);
}

function contextSnapshot(generation, fallbackTokens = 0) {
  const metadata = generation?.context;
  const compacted = generation?.compacted === true;
  const reportedMaxTokens = tokens(metadata?.maxTokens) || null;
  const estimatedUsedTokens = metadata?.usedTokens ?? null;
  const hasProviderTotal = positive(generation?.providerInputTokens);
  const usedTokens = tokens(hasProviderTotal ? generation.providerInputTokens
    : estimatedUsedTokens ?? fallbackTokens);
  const maxTokens = reportedMaxTokens >= usedTokens ? reportedMaxTokens : null;
  const groups = categoryGroups(metadata?.categories ?? []);
  const total = groups.reduce((sum, group) => sum + group.tokens, 0);
  const shares = groups.map((group, index) => {
    const exact = usedTokens * (group.tokens / total);
    const whole = Math.floor(exact);
    return { index, whole, remainder: exact - whole };
  });
  const remaining = usedTokens - shares.reduce((sum, share) => sum + share.whole, 0);
  const ranked = [...shares].sort((a, b) => b.remainder - a.remainder);
  for (const share of ranked.slice(0, remaining)) share.whole++;
  const categories = groups.map((group, index) => ({
    ...group, reportedTokens: group.tokens, tokens: shares[index].whole,
    percent: percent(shares[index].whole, maxTokens), estimated: true,
  }));
  if (!categories.length && usedTokens > 0) {
    categories.push({ key: 'input', kind: 'input', label: 'Input', tokens: usedTokens,
      percent: percent(usedTokens, maxTokens), estimated: compacted || !hasProviderTotal });
  }
  const freeTokens = maxTokens == null ? null : maxTokens - usedTokens;
  if (freeTokens != null) {
    categories.push({ key: 'free', kind: 'free', label: 'Free', tokens: freeTokens,
      percent: percent(freeTokens, maxTokens), estimated: compacted || !hasProviderTotal });
  }
  const source = compacted ? 'compacted-estimate' : hasProviderTotal ? 'provider-usage'
    : estimatedUsedTokens != null ? 'client-estimate' : 'fallback';
  return {
    usedTokens, maxTokens, reportedMaxTokens, estimatedUsedTokens, usedPercent: percent(usedTokens, maxTokens),
    freeTokens, freePercent: percent(freeTokens, maxTokens), categories, compacted, source,
  };
}

function shortModelName(name) {
  const clean = String(name ?? '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const geminiElement = clean.match(/^gemini[\s-]+(?:4[\s-]+)?(helium|hydrogen|neon|carbon|argon)\b/i);
  if (geminiElement) return titleCase(geminiElement[1]);
  const gemini4 = clean.match(/^gemini[\s-]+4[\s-]+([a-z0-9]+)/i);
  if (gemini4) return titleCase(gemini4[1]);
  const gemini = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+(pro|flash)/i);
  if (gemini) return gemini[1] + ' ' + titleCase(gemini[2]);
  return clean.replace(/-(?:high|xhigh|medium|low|trial|n)$/i, '') || 'Unknown';
}

function titleCase(word) {
  return word[0].toUpperCase() + word.slice(1).toLowerCase();
}

function compactGeneration(latestGen, generations = [], checkpoints = []) {
  if (!latestGen) return latestGen;
  let lastCheckpoint;
  for (const checkpoint of checkpoints) {
    const entry = typeof checkpoint === 'number' ? { stepIndex: checkpoint } : checkpoint;
    if (Number.isInteger(entry?.stepIndex) &&
        (!lastCheckpoint || entry.stepIndex >= lastCheckpoint.stepIndex)) lastCheckpoint = entry;
  }
  let latestStepIndex = -Infinity;
  for (const generation of generations.length ? generations : [latestGen]) {
    for (const index of generation.stepIndices ?? []) latestStepIndex = Math.max(latestStepIndex, index);
  }
  if (!lastCheckpoint || !Number.isFinite(latestStepIndex) ||
      lastCheckpoint.stepIndex <= latestStepIndex) return latestGen;

  const summaryTokens = tokens(lastCheckpoint.summaryTokens);
  const original = latestGen.context?.categories ?? [];
  let categories = original;
  let projectedTokens = null;
  let estimatedUsedTokens = latestGen.context?.usedTokens ?? null;
  if (original.length) {
    const isMessage = group => categoryKind(group.label) === 'messages';
    const nonMessage = original.filter(group => !isMessage(group));
    const messages = original.find(isMessage);
    const nonMessageTokens = nonMessage.reduce((sum, group) => sum + tokens(group.tokens), 0);
    categories = [...nonMessage];
    if (summaryTokens || messages) {
      categories.push({ ...messages, key: messages?.key ?? 'messages',
        label: messages?.label ?? 'Chat Messages', tokens: summaryTokens, children: [] });
    }
    estimatedUsedTokens = nonMessageTokens + summaryTokens;
    if (positive(latestGen.providerInputTokens) || generations.some(g => positive(g.providerInputTokens))) {
      const delta = (latestGen.context?.usedTokens ?? 0) - (latestGen.providerInputTokens ?? 0);
      const baseline = generations.find(g => positive(g.providerInputTokens) &&
        g.context?.usedTokens > g.providerInputTokens);
      const rawOffset = positive(latestGen.providerInputTokens) && delta > 0 ? delta
        : baseline ? baseline.context.usedTokens - baseline.providerInputTokens : 0;
      projectedTokens = estimatedUsedTokens - Math.min(rawOffset, Math.floor(nonMessageTokens * 0.45));
    }
  } else if (summaryTokens > 0) {
    const first = generations.find(g => positive(g.providerInputTokens));
    projectedTokens = first && first.providerInputTokens < latestGen.providerInputTokens
      ? first.providerInputTokens + summaryTokens : summaryTokens;
    estimatedUsedTokens = summaryTokens;
  } else {
    projectedTokens = latestGen.providerInputTokens;
  }

  return {
    ...latestGen, compacted: true, providerInputTokens: projectedTokens,
    inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    context: latestGen.context ? { ...latestGen.context, usedTokens: estimatedUsedTokens, categories } : null,
  };
}

function modelRole(generation, executionModelEnum) {
  if (generation.role) return generation.role;
  if (!executionModelEnum || !generation.modelEnum) return '';
  return generation.modelEnum === executionModelEnum ? 'execution' : 'planner';
}

function hasContext(generation) {
  return positive(generation?.providerInputTokens) || positive(generation?.context?.maxTokens) ||
    positive(generation?.context?.usedTokens);
}

function modelContexts(generations = [], checkpointSteps = [], checkpoints = []) {
  const valid = generations.filter(g => g.modelName && hasContext(g));
  const executionModelEnum = generations.findLast(g => g.executionModelEnum)?.executionModelEnum;
  const hasOrchestrator = Boolean(executionModelEnum) || valid.some(g =>
    g.role === 'execution' || g.role === 'planner' || /orchestrator/i.test(g.modelName));
  const byModel = new Map();
  let current;
  for (const generation of valid) {
    const role = modelRole(generation, executionModelEnum) || (hasOrchestrator ? 'planner' : '');
    const shortName = shortModelName(generation.modelName);
    const identity = /orchestrator/i.test(generation.modelName)
      ? generation.modelName.toLowerCase().replace(/\s*\((low|medium|high|xhigh|thinking)\)$/i, '')
      : shortName.toLowerCase();
    const key = role + ':' + identity;
    const previous = byModel.get(key);
    const used = tokens(positive(generation.providerInputTokens)
      ? generation.providerInputTokens : generation.context?.usedTokens);
    const capacity = tokens(generation.context?.maxTokens) || previous?.maxTokens || null;
    const maxTokens = capacity >= used ? capacity : null;
    const dropped = previous && used < previous.usedTokens * 0.72 && previous.usedTokens - used > 30000;
    current = {
      key, role, shortName, fullName: generation.modelName, usedTokens: used, maxTokens,
      usedPercent: percent(used, maxTokens), compactions: (previous?.compactions ?? 0) + Number(Boolean(dropped)),
      isCurrent: false, compacted: false,
    };
    byModel.set(key, current);
  }
  const latest = valid.at(-1);
  const compacted = compactGeneration(latest, generations, checkpoints.length ? checkpoints : checkpointSteps);
  if (current) {
    current.isCurrent = true;
    if (compacted?.compacted) {
      const snapshot = contextSnapshot(compacted);
      current.usedTokens = snapshot.usedTokens;
      if (current.maxTokens == null || current.maxTokens < snapshot.usedTokens) current.maxTokens = snapshot.maxTokens;
      current.usedPercent = percent(current.usedTokens, current.maxTokens);
      current.compacted = true;
    }
  }
  const models = [...byModel.values()];
  const inferred = models.reduce((sum, model) => sum + model.compactions, 0);
  const compactions = Math.max(checkpointSteps.length, checkpoints.length, inferred);
  if (current && (models.length === 1 || current.compacted)) current.compactions += compactions - inferred;
  return { models, hasOrchestrator, compactions };
}

module.exports = { contextSnapshot, compactGeneration, modelContexts, shortModelName, modelRole, hasContext };
