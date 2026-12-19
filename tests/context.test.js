'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { contextSnapshot, compactGeneration, modelContexts, shortModelName } = require('../src/core/context');

const grouping = [
  { key: 'system', label: 'System Prompt', tokens: 6, children: [{ label: 'skills', tokens: 2 }] },
  { key: 'tools', label: 'Tool Definitions', tokens: 3 },
  { key: 'messages', label: 'Chat Messages', tokens: 11 },
];

test('apportions tokens by largest remainder and extracts Skills from System', () => {
  const snapshot = contextSnapshot({ providerInputTokens: 17, context: {
    maxTokens: 100, usedTokens: 20, categories: grouping,
  } });
  assert.equal(snapshot.source, 'provider-usage');
  assert.equal(snapshot.compacted, false);
  assert.equal(snapshot.usedPercent, 17);
  assert.deepEqual(snapshot.categories.map(({ kind, tokens }) => [kind, tokens]),
    [['system', 3], ['skills', 2], ['tools', 3], ['messages', 9], ['free', 83]]);
  assert.equal(snapshot.categories.reduce((sum, group) => sum + group.tokens, 0), 100);
  assert(snapshot.categories.slice(0, -1).every(group => group.estimated));
});

test('handles missing and inconsistent capacity and preserves input fallback', () => {
  const noCapacity = contextSnapshot({ providerInputTokens: 42, context: { maxTokens: 40, usedTokens: 30 } });
  assert.equal(noCapacity.usedTokens, 42);
  assert.equal(noCapacity.reportedMaxTokens, 40);
  assert.equal(noCapacity.maxTokens, null);
  assert.equal(noCapacity.usedPercent, null);
  assert.equal(contextSnapshot(null, 4).usedTokens, 4);
  assert.equal(contextSnapshot({ context: { maxTokens: 100, usedTokens: 25 } }).source, 'client-estimate');
});

test('trailing checkpoint reports compacted-estimate even with projected provider input', () => {
  const gen = { stepIndices: [30], providerInputTokens: 18, inputTokens: 7, cacheReadTokens: 11,
    context: { maxTokens: 100, usedTokens: 20, categories: grouping } };
  const compacted = compactGeneration(gen, [gen], [{ stepIndex: 40, summaryTokens: 2 }, 25]);
  assert.equal(compacted.providerInputTokens, 9);
  assert.equal(compacted.cacheReadTokens, 0);
  const snapshot = contextSnapshot(compacted);
  assert.equal(snapshot.compacted, true);
  assert.equal(snapshot.source, 'compacted-estimate');
  assert.equal(snapshot.usedTokens, 9);
  assert.equal(snapshot.categories.find(category => category.kind === 'messages').reportedTokens, 2);
  assert.equal(contextSnapshot({ compacted: true }).source, 'compacted-estimate');
  assert.equal(gen.context.categories.at(-1).tokens, 11);
  assert.equal(compactGeneration(gen, [gen, { stepIndices: [41] }], [40]), gen);
});

test('splits planner and execution model usage and counts explicit and observed compactions', () => {
  const gen = (name, modelEnum, used, index, capacity = 200000) => ({
    modelName: name, modelEnum, providerInputTokens: used, context: { maxTokens: capacity, usedTokens: used },
    stepIndices: [index],
  });
  const models = [
    { ...gen('Orchestrator (Gemini 4 Neon)', 8, 100000, 1), executionModelEnum: 7 },
    gen('Gemini 4 Hydrogen (High)', 7, 80000, 2),
    gen('Gemini 4 Hydrogen (Low)', 7, 30000, 3, null),
  ];
  const view = modelContexts(models, [2, 4], [{ stepIndex: 4, summaryTokens: 1200 }]);
  assert.equal(view.hasOrchestrator, true);
  assert.deepEqual(view.models.map(entry => [entry.role, entry.shortName, entry.isCurrent]),
    [['planner', 'Orchestrator', false], ['execution', 'Hydrogen', true]]);
  assert.equal(view.models[1].maxTokens, 200000);
  assert.equal(view.models[1].usedTokens, 1200);
  assert.equal(view.models[1].compacted, true);
  assert.equal(view.compactions, 2);
  assert.equal(shortModelName('Gemini 2.5 Pro (High)'), '2.5 Pro');
  assert.equal(shortModelName('Gemini Neon (High)'), 'Neon');
  assert.equal(shortModelName('Gemini Helium (XHigh)'), 'Helium');
  assert.equal(shortModelName('Gemini Carbon (Medium)'), 'Carbon');
  assert.equal(shortModelName('Gemini Hydrogen (Low)'), 'Hydrogen');
});
