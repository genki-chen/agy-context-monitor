'use strict';

// Wire reader adapted from agy-max. See THIRD_PARTY_NOTICES.md.
function readVarint(data, cursor) {
  let value = 0n;
  for (let shift = 0n; shift < 70n && cursor.offset < data.length; shift += 7n) {
    const byte = data[cursor.offset++];
    if (shift === 63n && byte > 1) break;
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return value;
  }
  throw new Error('Invalid protobuf varint');
}

function fields(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  const result = new Map();
  const cursor = { offset: 0 };
  while (cursor.offset < data.length) {
    const key = readVarint(data, cursor);
    const number = Number(key >> 3n);
    if (number < 1 || number > 0x1fffffff) throw new Error('Invalid protobuf field');
    const wire = Number(key & 7n);
    let value;
    if (wire === 0) {
      value = Number(BigInt.asIntN(64, readVarint(data, cursor)));
    } else {
      if (![1, 2, 5].includes(wire)) throw new Error('Unsupported protobuf wire type');
      const length = wire === 2 ? Number(readVarint(data, cursor)) : wire === 1 ? 8 : 4;
      if (length > data.length - cursor.offset) throw new Error('Truncated protobuf');
      value = data.subarray(cursor.offset, cursor.offset + length);
      cursor.offset += length;
    }
    if (!result.has(number)) result.set(number, []);
    result.get(number).push(value);
  }
  return result;
}

const first = (map, number, fallback = null) => map.get(number)?.[0] ?? fallback;
const nested = (map, number) => fields(first(map, number));
const string = (map, number) => first(map, number)?.toString('utf8') ?? '';

function milliseconds(bytes) {
  if (bytes == null) return null;
  const map = fields(bytes);
  return first(map, 1, 0) * 1000 + first(map, 2, 0) / 1e6;
}

function packedVarints(data) {
  const cursor = { offset: 0 };
  const values = [];
  while (cursor.offset < data.length) {
    values.push(Number(BigInt.asIntN(64, readVarint(data, cursor))));
  }
  return values;
}

module.exports = { fields, first, nested, string, milliseconds, packedVarints };
