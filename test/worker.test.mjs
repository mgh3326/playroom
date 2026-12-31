import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import worker, { handle } from '../src/worker.js';
import { metaKey } from '../src/shared.js';
import { FakeBucket } from './fake-bucket.mjs';
import { WASM } from './unity-like.mjs';

const ID = 'abcdefghijkmnpqrstuvwxyz23';
const OTHER = '23456789abcdefghijkmnpqrst';
const EXPIRES = '2026-06-01T12:00:00.000Z';
const BEFORE = Date.parse(EXPIRES) - 30 * 86_400_000;
const TEXT = '0123456789';

function setup() {
  const bucket = new FakeBucket();
  const files = bucket.addFolder(
    ID,
    {
      'index.html': { body: '<p>hello</p>', type: 'text/html; charset=utf-8' },
      'ten.txt': TEXT,
      'sub dir/a b#?.txt': 'odd name',
      'Build/demo.wasm.br': { body: brotliCompressSync(WASM), type: 'application/wasm', encoding: 'br' },
    },
    { expires: EXPIRES },
  );
  const ask = (path, { method = 'GET', headers, now = BEFORE } = {}) =>
    handle(new Request(`https://example.test${path}`, { method, headers }), { BUCKET: bucket.binding }, () => now);
  return { bucket, files, ask };
}

const snapshot = async (response) => ({
  status: response.status,
  headers: Object.fromEntries(response.headers),
  body: await response.text(),
});

test('serves index.html at the folder address and redirects to the slash', async () => {
  const { ask } = setup();
  const index = await ask(`/p/${ID}/`);
  assert.equal(index.status, 200);
  assert.equal(await index.text(), '<p>hello</p>');
  const bare = await ask(`/p/${ID}?mode=1`);
  assert.equal(bare.status, 302);
  assert.equal(bare.headers.get('location'), `/p/${ID}/?mode=1`);
});

test('every refusal is the same 404', async () => {
  const { bucket, ask } = setup();
  bucket.addFolder(OTHER, { 'index.html': 'other', 'other.txt': 'secret of the other folder' });
  bucket.objects.delete(metaKey(OTHER)); // files without meta.json: an unfinished upload
  const unknown = 'z'.repeat(26);
  const paths = [
    '/',
    '/p',
    '/p/',
    '/favicon.ico',
    '/p/short/',
    `/p/${ID.toUpperCase()}/`,
    `/p/${unknown}`,
    `/p/${unknown}/`,
    `/p/${OTHER}`,
    `/p/${OTHER}/`,
    `/p/${OTHER}/other.txt`,
    `/p/${ID}/nothing.txt`,
    `/p/${ID}/meta.json`,
    `/p/${ID}/files/ten.txt`,
    `/p/${ID}/Build/`,
    `/p/${ID}/ten.txt/`,
    `/p/${ID}//ten.txt`,
    `/p/${ID}/%2e%2e/meta.json`,
    `/p/${ID}/%2E%2E%2Fmeta.json`,
    `/p/${ID}/..%2f..%2f${ID}%2fmeta.json`,
    `/p/${ID}/sub%20dir%2Fa%20b%23%3F.txt`,
    `/p/${ID}/%zz`,
  ];
  const expected = await snapshot(await ask('/'));
  assert.equal(expected.status, 404);
  for (const path of paths) {
    assert.deepEqual(await snapshot(await ask(path)), expected, path);
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    assert.deepEqual(await snapshot(await ask(`/p/${ID}/ten.txt`, { method })), expected, method);
  }
});

test('a broken meta.json is as good as none', async () => {
  const { bucket, ask } = setup();
  for (const text of ['', '{', '{}', JSON.stringify({ title: 't', expires: 'soon', files: [] })]) {
    bucket.set(metaKey(ID), text);
    assert.equal((await ask(`/p/${ID}/`)).status, 404, text);
  }
});

test('a listed name with spaces and marks is served', async () => {
  const { ask } = setup();
  const response = await ask(`/p/${ID}/sub%20dir/a%20b%23%3F.txt`);
  assert.equal(await response.text(), 'odd name');
});

test('expires at the exact second', async () => {
  const { ask } = setup();
  const end = Date.parse(EXPIRES);
  assert.equal((await ask(`/p/${ID}/ten.txt`, { now: end - 1 })).status, 200);
  for (const path of [`/p/${ID}`, `/p/${ID}/`, `/p/${ID}/ten.txt`, `/p/${ID}/nothing`]) {
    const gone = await ask(path, { now: end });
    assert.equal(gone.status, 410, path);
    assert.equal(await gone.text(), 'This link has expired.\n');
    assert.equal(gone.headers.get('cache-control'), 'no-store');
  }
  const conditional = await ask(`/p/${ID}/ten.txt`, { now: end, headers: { 'If-None-Match': '*' } });
  assert.equal(conditional.status, 410);
});

test('caches for at most an hour and never past the expiry', async () => {
  const { ask } = setup();
  const end = Date.parse(EXPIRES);
  const cache = async (now) => (await ask(`/p/${ID}/ten.txt`, { now })).headers.get('cache-control');
  assert.equal(await cache(BEFORE), 'private, max-age=3600, must-revalidate');
  assert.equal(await cache(end - 90_500), 'private, max-age=90, must-revalidate');
  assert.equal(await cache(end - 999), 'no-store');
});

test('HEAD gives the headers of GET and no body', async () => {
  const { bucket, ask } = setup();
  const get = await ask(`/p/${ID}/ten.txt`);
  const head = await ask(`/p/${ID}/ten.txt`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.deepEqual(Object.fromEntries(head.headers), Object.fromEntries(get.headers));
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(bucket.log.filter((line) => line.startsWith('read ') && line.endsWith('ten.txt')).length, 1);
  const missing = await ask(`/p/${ID}/nothing`, { method: 'HEAD' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body, null);
  const ranged = await ask(`/p/${ID}/ten.txt`, { method: 'HEAD', headers: { Range: 'bytes=0-1' } });
  assert.equal(ranged.status, 200);
});

test('sends the header set on every answer, without cookies or CORS', async () => {
  const { files, ask } = setup();
  const answers = [
    await ask(`/p/${ID}/ten.txt`, { headers: { Origin: 'https://elsewhere.test' } }),
    await ask(`/p/${ID}`),
    await ask('/nothing'),
    await ask('/robots.txt'),
    await ask(`/p/${ID}/`, { now: Date.parse(EXPIRES) }),
    await ask(`/p/${ID}/ten.txt`, { headers: { Range: 'bytes=99-' } }),
  ];
  for (const { headers } of answers) {
    assert.equal(headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    assert.equal(headers.get('referrer-policy'), 'no-referrer');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headers.get('set-cookie'), null);
    assert.equal([...headers.keys()].some((name) => name.startsWith('access-control-')), false);
  }
  const file = answers[0];
  assert.equal(file.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(file.headers.get('etag'), `"${files[1].sha256}"`);
  assert.equal(file.headers.get('accept-ranges'), 'bytes');
  assert.equal(file.headers.get('content-encoding'), null);
});

test('robots.txt disallows everything', async () => {
  const { ask } = setup();
  assert.equal(await (await ask('/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
});

test('ranges: first, middle, last, suffix and bad ones', async () => {
  const { ask } = setup();
  const range = (value) => ask(`/p/${ID}/ten.txt`, { headers: { Range: value } });
  const cases = [
    ['bytes=0-1', '01', 'bytes 0-1/10'],
    ['bytes=3-6', '3456', 'bytes 3-6/10'],
    ['bytes=9-9', '9', 'bytes 9-9/10'],
    ['bytes=7-', '789', 'bytes 7-9/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes=-99', TEXT, 'bytes 0-9/10'],
    ['bytes=8-99', '89', 'bytes 8-9/10'],
  ];
  for (const [header, body, contentRange] of cases) {
    const response = await range(header);
    assert.equal(response.status, 206, header);
    assert.equal(await response.text(), body, header);
    assert.equal(response.headers.get('content-range'), contentRange, header);
    assert.equal(response.headers.get('content-length'), String(body.length), header);
  }
  for (const header of ['bytes=10-', 'bytes=20-30', 'bytes=-0']) {
    const response = await range(header);
    assert.equal(response.status, 416, header);
    assert.equal(response.headers.get('content-range'), 'bytes */10', header);
  }
  // A header that is not one valid byte range is ignored.
  for (const header of ['bytes=', 'bytes=-', 'bytes=5-2', 'bytes=0-1,3-4', 'items=0-1', 'bytes=a-b']) {
    const response = await range(header);
    assert.equal(response.status, 200, header);
    assert.equal(await response.text(), TEXT, header);
  }
});

test('ETag: If-None-Match gives 304, a stale If-Range gives the whole file', async () => {
  const { files, ask } = setup();
  const etag = `"${files[1].sha256}"`;
  const get = (headers) => ask(`/p/${ID}/ten.txt`, { headers });
  for (const value of [etag, `W/${etag}`, `"x", ${etag}`]) {
    const response = await get({ 'If-None-Match': value });
    assert.equal(response.status, 304, value);
    assert.equal(response.body, null);
  }
  assert.equal((await get({ 'If-None-Match': '"x"' })).status, 200);
  assert.equal((await get({ Range: 'bytes=0-1', 'If-Range': etag })).status, 206);
  assert.equal((await get({ Range: 'bytes=0-1', 'If-Range': '"old"' })).status, 200);
});

test('brotli wasm keeps its stored bytes, typed as wasm and marked br', async () => {
  const { ask } = setup();
  const response = await ask(`/p/${ID}/Build/demo.wasm.br`);
  assert.equal(response.headers.get('content-type'), 'application/wasm');
  assert.equal(response.headers.get('content-encoding'), 'br');
  assert.equal(response.headers.get('cache-control'), 'private, max-age=3600, must-revalidate, no-transform');
  assert.deepEqual(brotliDecompressSync(Buffer.from(await response.arrayBuffer())), WASM);
});

test('the default export answers with the real clock', async () => {
  const bucket = new FakeBucket();
  bucket.addFolder(ID, { 'index.html': 'x' }, { expires: '2000-01-01T00:00:00.000Z' });
  const response = await worker.fetch(new Request(`https://example.test/p/${ID}/`), { BUCKET: bucket.binding });
  assert.equal(response.status, 410);
});
