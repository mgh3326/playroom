import assert from 'node:assert/strict';
import { test } from 'node:test';
import { restStore } from '../lib/r2.mjs';

const BASE = 'https://api.cloudflare.com/client/v4/accounts/acc/r2/buckets/playroom/objects';

function fake(...answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, ...init });
    const answer = answers.shift() ?? { body: '{}' };
    return new Response(answer.body ?? '', { status: answer.status ?? 200, headers: answer.headers });
  };
  return { calls, store: restStore({ accountId: 'acc', token: 'tok', bucket: 'playroom', fetch }) };
}

const json = (value) => ({ body: JSON.stringify(value) });
const failure = (status, code, message, headers) => ({
  status,
  headers,
  body: JSON.stringify({ success: false, errors: [{ code, message }] }),
});

test('lists every page', async () => {
  const { calls, store } = fake(
    json({ success: true, result: [{ key: 'a', size: 1 }], result_info: { is_truncated: true, cursor: 'next' } }),
    json({ success: true, result: [{ key: 'b', size: '2' }], result_info: { is_truncated: false } }),
  );
  assert.deepEqual(await store.list('p/'), [
    { key: 'a', size: 1 },
    { key: 'b', size: 2 },
  ]);
  assert.equal(calls[0].url, `${BASE}?per_page=1000&prefix=p%2F`);
  assert.equal(calls[1].url, `${BASE}?per_page=1000&prefix=p%2F&cursor=next`);
  assert.equal(calls[0].headers.Authorization, 'Bearer tok');
});

test('will not take a cut-off or unreadable listing for the whole bucket', async () => {
  for (const answer of [
    json({ success: true, result: [], result_info: { is_truncated: true } }),
    json({ success: false, result: [] }),
    { body: '<html>' },
  ]) {
    await assert.rejects(fake(answer).store.list(''), /unexpected answer/);
  }
});

test('escapes each part of a key and sends the body with its type', async () => {
  const { calls, store } = fake();
  await store.put('p/x/files/a b/#?%.txt', Buffer.from('hi'), 'text/plain');
  assert.equal(calls[0].url, `${BASE}/p/x/files/a%20b/%23%3F%25.txt`);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].headers['Content-Type'], 'text/plain');
  assert.equal(calls[0].body.toString(), 'hi');
});

test('tells a missing object from a missing bucket', async () => {
  const noKey = failure(404, 10007, 'The specified key does not exist.');
  const noBucket = failure(404, 10006, 'The specified bucket does not exist.');
  assert.equal(await fake(noKey).store.get('k'), null);
  await fake(noKey).store.delete('k');
  await assert.rejects(fake(noBucket).store.get('k'), /bucket does not exist/);
  await assert.rejects(fake(noBucket).store.delete('k'), /bucket does not exist/);
  await assert.rejects(fake(noKey).store.put('k', 'x', 't'), /HTTP 404/);
});

test('passes on the wait the service asks for', async () => {
  const { store } = fake(failure(429, 971, 'rate limited', { 'retry-after': '12' }));
  await assert.rejects(store.delete('k'), { status: 429, retryAfter: 12 });
});
