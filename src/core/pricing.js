'use strict';

// Offline baseline verified against https://aistudio.google.com/docs/models and
// https://aistudio.google.com/docs/pricing on 2026-12-19.
// USD per million tokens (Standard paid tier; Gemini Carbon/Argon intro rates ended 2026-11-30).
const BASELINE_RATES = [
  { model: 'gemini-carbon', input: 2, cache: 0.1, output: 10, until: '2026-12-01',
    next: { input: 4, cache: 0.2, output: 20 } },
  { model: 'gemini-argon', input: 2, cache: 0.1, output: 10, until: '2026-12-01',
    next: { input: 4, cache: 0.2, output: 20 } },
  { model: 'gemini-neon', input: 3, cache: 0.15, output: 15 },
  { model: 'gemini-hydrogen', input: 1.5, cache: 0.075, output: 7.5 },
  { model: 'gemini-helium', input: 1.5, cache: 0.075, output: 7.5 },
  { model: 'claude-opus-5-5', input: 4, cache: 0.2, output: 20 },
  { model: 'claude-sonnet-5-5', input: 2, cache: 0.1, output: 10 },
];

function modelKey(label) {
  return String(label ?? '').toLowerCase().replace(/\([^)]*\)/g, '').trim()
    .replace(/\s+/g, '-').replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
}

function normalizePricingModel(key) {
  return String(key ?? '').replace(/^gemini-4-(carbon|argon|neon|hydrogen|helium)(?=$|-)/, 'gemini-$1');
}

function pricingKey(request) {
  const raw = String(request.model ?? '');
  if (!/orchestrator/i.test(raw)) return normalizePricingModel(modelKey(raw));
  const explicitModel = raw.match(/claude[\s-]+(?:opus|sonnet|haiku)[\s-]+\d+[.-]\d+|gemini[\s-]+\d+(?:\.\d+)?[\s-]+flash/i);
  if (explicitModel) return modelKey(explicitModel[0]);
  const variant = raw.match(/\b(helium|hydrogen|neon|argon|carbon)\b/i);
  if (variant) return 'gemini-' + variant[0].toLowerCase();
  return request.role === 'execution' ? 'gemini-hydrogen' : 'gemini-carbon';
}

function resolveRate(request, rates = BASELINE_RATES, now = Date.now()) {
  if (!request || !Array.isArray(rates)) return null;
  const key = pricingKey(request);
  let rate;
  let rateKeyLength = -1;
  for (const candidate of rates) {
    if (!candidate?.model) continue;
    const candidateKey = normalizePricingModel(modelKey(candidate.model));
    if ((key === candidateKey || key.startsWith(candidateKey + '-')) && candidateKey.length > rateKeyLength) {
      rate = candidate;
      rateKeyLength = candidateKey.length;
    }
  }
  if (!rate) return null;
  const date = new Date(request.timestampMs ?? now);
  const day = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
  return rate.until && day >= rate.until ? rate.next ?? null : rate;
}

function estimateCost(request, rates = BASELINE_RATES, now = Date.now()) {
  const active = resolveRate(request, rates, now);
  if (!active) return null;
  const cost = ((request.inputTokens ?? 0) * active.input + (request.cacheReadTokens ?? 0) * active.cache +
    (request.outputTokens ?? 0) * active.output) / 1e6;
  return Number.isFinite(cost) ? cost : null;
}

module.exports = { BASELINE_RATES, resolveRate, estimateCost, modelKey };
