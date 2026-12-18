import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Sha256 } from '../src/sha256.ts';

// Ledgers hold hashes written by node:crypto, so the portable one must give the same digest, however the
// input arrives in pieces.

test('agrees with node:crypto at every length across the padding boundaries, whole and in pieces', () => {
  for (let n = 0; n <= 300; n++) {
    const data = randomBytes(n);
    const want = createHash('sha256').update(data).digest('hex');
    assert.equal(new Sha256().update(data).hex(), want, `length ${n}`);
    const h = new Sha256();
    for (let i = 0; i < n; ) { const step = 1 + ((i * 7) % 70); h.update(data.subarray(i, i + step)); i += step; }
    assert.equal(h.hex(), want, `length ${n} in pieces`);
  }
});

test('a string is hashed as its UTF-8, a lone surrogate included', () => {
  for (const s of ['', 'abc', '{"a":"é","b":"😀"}', 'x\uD800y']) {
    assert.equal(new Sha256().update(s).hex(), createHash('sha256').update(s).digest('hex'), s);
  }
});

test('a large input in uneven chunks', () => {
  const data = randomBytes(1_000_003);
  const h = new Sha256();
  for (let i = 0; i < data.length; i += 65_537) h.update(data.subarray(i, i + 65_537));
  assert.equal(h.hex(), createHash('sha256').update(data).digest('hex'));
});
