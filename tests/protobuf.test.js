'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fields, first, nested, string, milliseconds, packedVarints } = require('../src/core/protobuf');
const { decodeGeneration } = require('../src/core/database');
const { message, timestamp, varint, generationBlob } = require('./fixtures');

test('decodes varints, repeated fields, nested UTF-8 and fixed-width wire values', () => {
  const data = Buffer.concat([
    message([1, 321], [1, -1], [2, message([1, '会话'])]),
    Buffer.from([3 * 8 + 1, 8, 7, 6, 5, 4, 3, 2, 1]),
    Buffer.from([4 * 8 + 5, 1, 2, 3, 4]),
  ]);
  const decoded = fields(new Uint8Array(data));
  assert.deepEqual(decoded.get(1), [321, -1]);
  assert.equal(first(decoded, 1), 321);
  assert.equal(first(decoded, 5, 42), 42);
  assert.equal(string(nested(decoded, 2), 1), '会话');
  assert.equal(string(decoded, 5), '');
  assert.equal(decoded.get(3)[0].length, 8);
  assert.equal(decoded.get(4)[0].length, 4);
});

test('rejects invalid keys, truncated payloads, and overflowing varints', () => {
  for (const data of [
    [0], [11], [8, 128], [10, 4, 1], [13, 1],
    [8, ...Array(9).fill(128), 2],
  ]) assert.throws(() => fields(Buffer.from(data)), /protobuf/);
  assert.throws(() => packedVarints(Buffer.from([128])), /varint/);
  assert.deepEqual(packedVarints(Buffer.concat([varint(0), varint(130), varint(999999)])), [0, 130, 999999]);
});

test('converts protobuf seconds and nanos into milliseconds', () => {
  assert.equal(milliseconds(timestamp(1732000001234)), 1732000001234);
  assert.equal(milliseconds(message([1, 2], [2, 125000])), 2000.125);
  assert.equal(milliseconds(null), null);
});

test('decodes provider usage, role, retry, packed step and category metadata', () => {
  const data = decodeGeneration(generationBlob({ step: 130, executionModelEnum: 78 }));
  assert.equal(data.providerInputTokens, 48200);
  assert.equal(data.modelName, 'Gemini 4 Neon');
  assert.equal(data.modelEnum, 77);
  assert.equal(data.executionModelEnum, 78);
  assert.equal(data.role, 'planner');
  assert.deepEqual(data.stepIndices, [130]);
  assert.equal(data.requestId, 'request-1');
  assert.equal(data.retries, 1);
  assert.deepEqual(data.retryErrors, ['retry example']);
  assert.equal(data.ttftMs, 500);
  assert.equal(data.streamingMs, 1500);
  assert.equal(data.context.maxTokens, 1000000);
  assert.deepEqual(data.context.categories[0].children, [{ label: 'skills', tokens: 1000 }]);
});

test('falls back to older model labels and distinguishes missing from zero usage', () => {
  const old = decodeGeneration(message([1, message([19, 'Legacy'], [4, message([5, 0])])], [2, 9]));
  assert.equal(old.modelName, 'Legacy');
  assert.equal(old.providerInputTokens, 0);
  assert.deepEqual(old.stepIndices, [9]);
  assert.equal(decodeGeneration(message([1, message([19, 'Legacy'])])).providerInputTokens, null);
});
