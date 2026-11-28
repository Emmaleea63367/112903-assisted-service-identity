import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { openFeeds } from '../lab/feeds.mjs';

function payloadOf(envelope, publicKey) {
  const key = createPublicKey({ key: publicKey, format: 'jwk' });
  assert.ok(verify(null, Buffer.from(envelope.payload, 'ascii'), key, Buffer.from(envelope.signature, 'base64url')));
  const payload = JSON.parse(Buffer.from(envelope.payload, 'base64url'));
  assert.equal(payload.issuer, envelope.issuer);
  return payload;
}

test('资料来源返回可验真的原始记录，编号按来源查找', async t => {
  const server = await openFeeds();
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const health = await fetch(`${origin}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const base = `${origin}/sources`;
  const index = await (await fetch(base)).json();
  assert.ok(index.length > 1);
  for (const { id, actions } of index) {
    const source = `${base}/${id}`;
    const [publicKey, entries] = await Promise.all(['key', 'records'].map(async path => {
      const reply = await fetch(`${source}/${path}`);
      assert.equal(reply.status, 200);
      return reply.json();
    }));
    const expected = JSON.parse(await readFile(new URL(`../data/${id}.json`, import.meta.url), 'utf8')).records;
    const records = entries.map(entry => payloadOf(entry, publicKey));
    assert.deepEqual(records.map(({ issuer, ...entry }) => entry), expected);
    assert.equal(new Set(expected.map(entry => entry.id)).size, expected.length);
    const reference = await fetch(`${source}/records/${encodeURIComponent(expected[0].id)}`);
    assert.deepEqual(await reference.json(), [entries[0]]);
    const absent = await fetch(`${source}/records/absent`);
    assert.equal(absent.status, 404);
    if (actions.includes('proof')) {
      const challenge = { challenge: '仅用于当前演练的挑战', context: '本次办理' };
      const reply = await fetch(`${source}/proof`, {
        method: 'POST', body: JSON.stringify(challenge),
      });
      assert.equal(reply.status, 200);
      const proof = payloadOf(await reply.json(), publicKey);
      assert.equal(proof.challenge, challenge.challenge);
      assert.equal(proof.context, challenge.context);
    }
  }
});
