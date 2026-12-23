import { test } from 'vitest';
import assert from 'node:assert/strict';
import { decodeDmSegReply } from './danmaku-protobuf.js';

const varint = (n) => {
  n = BigInt.asUintN(64, BigInt(n));
  const o = [];
  while (n > 0x7fn) { o.push(Number(n & 0x7fn) | 0x80); n >>= 7n; }
  o.push(Number(n));
  return o;
};
const tag = (f, w) => varint((f << 3) | w);
const vint = (f, n) => [...tag(f, 0), ...varint(n)];
const str = (f, s) => {
  const b = [...Buffer.from(s, 'utf8')];
  return [...tag(f, 2), ...varint(b.length), ...b];
};
const elem = (body) => [...tag(1, 2), ...varint(body.length), ...body];

test('decodes UTF-8 text and large int64 IDs and ignores unused fields', () => {
  const e1 = [
    ...vint(1, 1234567890123456789n), ...vint(2, 61500), ...vint(3, 1), ...vint(4, 25), ...vint(5, 0xffffff),
    ...str(6, 'abcd1234'), ...str(7, '前排 hello'), ...vint(8, 1700000000), ...vint(9, 5), ...vint(11, 0),
    ...str(12, '1234567890123456789'),
  ];
  const e2 = [...vint(2, 1000), ...str(7, 'x'), ...vint(99, 7), ...str(98, 'unknown')];
  const out = decodeDmSegReply(Uint8Array.from([...elem(e1), ...elem(e2)]));
  assert.equal(out.length, 2);
  assert.equal(out[0].id, '1234567890123456789');
  assert.equal(out[0].progress, 61500);
  assert.equal(out[0].color, 0xffffff);
  assert.equal(out[0].content, '前排 hello');
  assert.equal(out[0].ctime, 1700000000);
  assert.equal(out[1].content, 'x');
  assert.equal(out[1].progress, 1000);
});

test('empty buffer gives no elems; truncated buffer throws', () => {
  assert.deepEqual(decodeDmSegReply(new Uint8Array()), []);
  assert.throws(() => decodeDmSegReply(Uint8Array.from([0x0a, 0x05, 0x01])), /truncated/);
});

test('accepts valid 10-byte signed int64 varints and rejects 11-byte varints', () => {
  // Valid 10-byte two's-complement int64 (-1) for ctime (field 8)
  const validNeg = elem([...vint(2, 5000), ...str(7, 'neg'), ...vint(8, -1n)]);
  const out = decodeDmSegReply(Uint8Array.from(validNeg));
  assert.equal(out.length, 1);
  assert.equal(out[0].ctime, -1);

  // 11-byte varint (10 continuation bytes + final byte) must be rejected
  const elevenByteVarint = Uint8Array.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
  assert.throws(() => decodeDmSegReply(elevenByteVarint), /varint too long/);
});

test('rejects length-delimited fields whose varint length exceeds remaining bytes', () => {
  // Field 1, wire type 2 (0x0a), with a huge 64-bit length (0xffffffffffffffff)
  const hugeLength = Uint8Array.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
  assert.throws(() => decodeDmSegReply(hugeLength), /truncated length-delimited field/);
});
