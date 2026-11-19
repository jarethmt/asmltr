'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { moveVerified, normaliseUids } = require('../integrations/types/mail/index.js');

/**
 * Fake IMAP server that reproduces the real failure: a single messageMove call only moves the
 * first `cap` uids it is given, and still resolves successfully. search() reports the truth.
 */
function fakeServer({ present, cap = Infinity }) {
  const box = new Set(present);
  const calls = [];
  return {
    box,
    calls,
    async messageMove(seq) {
      const asked = String(seq).split(',').map(Number);
      calls.push(asked.length);
      asked.slice(0, cap).forEach((u) => box.delete(u));   // silent partial move
    },
    async search({ uid }) {
      const asked = String(uid).split(',').map(Number);
      return asked.filter((u) => box.has(u));
    },
  };
}

test('normaliseUids dedupes, drops junk, keeps positive integers', () => {
  assert.deepEqual(normaliseUids([3, 3, '4', 0, -1, null, undefined, NaN, 'x']), [3, 4]);
  assert.deepEqual(normaliseUids(null), []);
  assert.deepEqual(normaliseUids([]), []);
});

test('empty uid list is a no-op, not an error', async () => {
  const s = fakeServer({ present: [] });
  assert.deepEqual(await moveVerified(s, { uids: [], to: 'Archive' }), { requested: 0, moved: 0, remaining: [] });
  assert.equal(s.calls.length, 0);
});

test('moved reflects the SERVER, not the request — the old bug', async () => {
  // 100 uids, server silently moves only 10 per command and we allow a single pass
  const uids = Array.from({ length: 100 }, (_, i) => i + 1);
  const s = fakeServer({ present: uids, cap: 10 });
  const r = await moveVerified(s, { uids, to: 'Archive', chunkSize: 100, passes: 1 });
  assert.equal(r.requested, 100);
  assert.equal(r.moved, 10, 'must report the 10 that actually left, not the 100 requested');
  assert.equal(r.remaining.length, 90);
});

test('chunking + retry passes drain a server that moves partially', async () => {
  const uids = Array.from({ length: 100 }, (_, i) => i + 1);
  const s = fakeServer({ present: uids, cap: 10 });
  const r = await moveVerified(s, { uids, to: 'Archive', chunkSize: 10, passes: 3 });
  assert.equal(r.moved, 100);
  assert.deepEqual(r.remaining, []);
  assert.equal(s.box.size, 0);
});

test('chunkSize is respected so no single command gets the whole set', async () => {
  const uids = Array.from({ length: 95 }, (_, i) => i + 1);
  const s = fakeServer({ present: uids });
  await moveVerified(s, { uids, to: 'Archive', chunkSize: 40 });
  assert.deepEqual(s.calls, [40, 40, 15]);
});

test('uids already absent count as moved rather than hanging the retry', async () => {
  const s = fakeServer({ present: [2] });
  const r = await moveVerified(s, { uids: [1, 2, 3], to: 'Archive' });
  assert.equal(r.moved, 3);
  assert.deepEqual(r.remaining, []);
});

test('a persistently failing move surfaces the error on the last pass', async () => {
  const s = fakeServer({ present: [1, 2] });
  s.messageMove = async () => { throw new Error('OVERQUOTA'); };
  await assert.rejects(() => moveVerified(s, { uids: [1, 2], to: 'Archive', passes: 2 }), /OVERQUOTA/);
});

test('a transient first-pass failure is retried, not fatal', async () => {
  const uids = [1, 2, 3];
  const s = fakeServer({ present: uids });
  const realMove = s.messageMove.bind(s);
  let n = 0;
  s.messageMove = async (seq, to, opt) => { if (n++ === 0) throw new Error('transient'); return realMove(seq, to, opt); };
  const r = await moveVerified(s, { uids, to: 'Archive', passes: 3 });
  assert.equal(r.moved, 3);
  assert.deepEqual(r.remaining, []);
});
