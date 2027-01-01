import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { run as runCommand } from '../lib/commands.mjs';
import { renderStepPage } from '../src/play-page.js';
import { handle } from '../src/worker.js';
import { PLAY_CONFIG_FILE, PlayConfigError, metaKey, parsePlayConfig } from '../src/shared.js';
import { FakeBucket } from './fake-bucket.mjs';

const ID = 'abcdefghijkmnpqrstuvwxyz23';
const OTHER = '23456789abcdefghijkmnpqrst';
const ORIGIN = 'https://example.test';
const EXPIRES = '2026-06-01T12:00:00.000Z';
const BEFORE = Date.parse(EXPIRES) - 30 * 86_400_000;
const NOW = Date.parse('2026-03-01T10:00:00.000Z');
const ENV = {
  CLOUDFLARE_API_TOKEN: 'token-test-0123456789',
  CLOUDFLARE_ACCOUNT_ID: 'account-test-0123456789',
  PLAYROOM_ORIGIN: ORIGIN,
};
const HTML = '<!doctype html><html><head><script src="game.js"></script></head><body><p>hi</p></body></html>';
const HASH = createHash('sha256').update(HTML).digest('hex');

const scratch = await mkdtemp(join(tmpdir(), 'playroom-play-test-'));
after(() => rm(scratch, { recursive: true, force: true }));

const config = {
  readyAfterMs: 1200,
  controls: {
    가속: { hold: { x: 0.75, y: 0.75 } },
    핸들: {
      wheel: { centre: { x: 0.25, y: 0.75 }, radius: 0.15, startAngle: 0 },
      release: '핸들 놓기',
    },
  },
};

function setup({ configText = JSON.stringify(config), withConfig = true } = {}) {
  const bucket = new FakeBucket();
  const files = {
    'index.html': { body: HTML, type: 'text/html; charset=utf-8' },
    'game.js': { body: '// game', type: 'text/javascript; charset=utf-8' },
    'ten.txt': { body: '0123456789', type: 'text/plain; charset=utf-8' },
  };
  if (withConfig) files[PLAY_CONFIG_FILE] = { body: configText, type: 'application/json' };
  bucket.addFolder(ID, files, { expires: EXPIRES });
  const ask = (path, { method = 'GET', headers, now = BEFORE } = {}) =>
    handle(new Request(`${ORIGIN}${path}`, { method, headers }), { BUCKET: bucket.binding }, () => now);
  return { bucket, ask };
}

const snapshot = async (response) => ({
  status: response.status,
  headers: [...response.headers],
  body: response.body === null ? null : await response.text(),
});

test('the folder address answers header for header and byte for byte as before', async () => {
  const { ask } = setup({ withConfig: false });
  assert.deepEqual(await snapshot(await ask(`/p/${ID}/`)), {
    status: 200,
    headers: [
      ['accept-ranges', 'bytes'],
      ['cache-control', 'private, max-age=3600, must-revalidate'],
      ['content-length', String(Buffer.byteLength(HTML))],
      ['content-type', 'text/html; charset=utf-8'],
      ['etag', `"${HASH}"`],
      ['referrer-policy', 'no-referrer'],
      ['x-content-type-options', 'nosniff'],
      ['x-robots-tag', 'noindex, nofollow, noarchive'],
    ],
    body: HTML,
  });
  const bare = await ask(`/p/${ID}?next=1`);
  assert.equal(bare.status, 302);
  assert.equal(bare.headers.get('location'), `/p/${ID}/?next=1`);
});

test('the panel and step pages are generated without writing to the bucket', async () => {
  const { bucket, ask } = setup();
  const before = [...bucket.log];
  const panel = await ask(`/p/${ID}/~play/`);
  assert.equal(panel.status, 200);
  assert.equal(panel.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(panel.headers.get('cache-control'), 'no-store');
  const html = await panel.text();
  assert.match(html, /id="panel"/);
  assert.match(html, /window\.playroomPlay/);
  assert.match(html, /"readyAfterMs":1200/);
  assert.match(html, /핸들 놓기/);

  const step = await ask(`/p/${ID}/~step/`);
  assert.equal(step.status, 200);
  assert.equal(step.headers.get('content-type'), 'text/html; charset=utf-8');
  const stepHtml = await step.text();
  assert.ok(stepHtml.includes(`<base href="/p/${ID}/">`));
  const scriptAt = stepHtml.indexOf('<script>');
  const gameAt = stepHtml.indexOf('<script src="game.js">');
  assert.ok(scriptAt >= 0 && gameAt >= 0 && scriptAt < gameAt);
  assert.ok(stepHtml.includes('<p>hi</p>'));
  assert.equal(bucket.log.filter((line) => line.startsWith('put ')).length, 0);
  assert.deepEqual(bucket.log.slice(0, before.length), before);
});

test('the step transform preserves a base and finds the real head', () => {
  const configFor = { readyAfterMs: 3000, controls: {} };
  const withBase = renderStepPage('<!doctype html><html><head><base href="Build/"><script src="game.js"></script></head><body></body></html>', {
    id: ID,
    config: configFor,
  });
  assert.ok(withBase.includes(`<base href="/p/${ID}/Build/">`));
  assert.ok(!withBase.includes(`<base href="/p/${ID}/">`));
  assert.ok(withBase.indexOf('<script>(') < withBase.indexOf('<script src="game.js">'));

  const comment = '<!doctype html><!-- <head> template --><html><head><script src="game.js"></script></head><body></body></html>';
  const commentOut = renderStepPage(comment, { id: ID, config: configFor });
  const runtimeAt = commentOut.indexOf('<script>(');
  assert.ok(runtimeAt > commentOut.indexOf('-->'), commentOut.slice(0, 160));
  assert.ok(runtimeAt < commentOut.indexOf('<script src="game.js">'));

  const raw = '<!doctype html><script>var tag="<head>";</script><html><head><script src="game.js"></script></head><body></body></html>';
  const rawOut = renderStepPage(raw, { id: ID, config: configFor });
  assert.ok(rawOut.indexOf('<script>(') > rawOut.indexOf('</script>'));
  assert.ok(rawOut.indexOf('<script>(') < rawOut.indexOf('<script src="game.js">'));
});

test('files under the step alias resolve to the folder file', async () => {
  const { ask } = setup();
  const direct = await snapshot(await ask(`/p/${ID}/ten.txt`));
  const alias = await snapshot(await ask(`/p/${ID}/~step/ten.txt`));
  assert.deepEqual(alias, direct);
  assert.deepEqual(await snapshot(await ask(`/p/${ID}/~step/ten.txt`, { method: 'HEAD' })), await snapshot(await ask(`/p/${ID}/ten.txt`, { method: 'HEAD' })));
  assert.equal((await ask(`/p/${ID}/~step/nope.txt`)).status, 404);
  const expired = await snapshot(await ask(`/p/${ID}/~step/ten.txt`, { now: Date.parse(EXPIRES) }));
  assert.equal(expired.status, 410);
});

test('HEAD returns the new page headers with no body', async () => {
  const { ask } = setup();
  for (const path of [`/p/${ID}/~play/`, `/p/${ID}/~step/`]) {
    const get = await ask(path);
    const head = await ask(path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.deepEqual([...head.headers], [...get.headers], path);
  }
});

test('new addresses follow expiry, unknown ids and refused paths', async () => {
  const { bucket, ask } = setup();
  bucket.addFolder(OTHER, { 'index.html': 'other' });
  bucket.objects.delete(metaKey(OTHER));
  const unknown = 'z'.repeat(26);
  const expected = await snapshot(await ask('/'));
  const paths = [
    `/p/${unknown}/~play/`,
    `/p/${unknown}/~step/`,
    `/p/${ID}/~play`,
    `/p/${ID}/~step`,
    `/p/${ID}/~play/x`,
    `/p/${ID}/~step/x`,
    `/p/${ID}/%7Eplay/`,
    `/p/${ID}/~play/%2e%2e%2ften.txt`,
    `/p/${OTHER}/~play/`,
    `/p/${OTHER}/~step/`,
    `/p/${OTHER}/~step/index.html`,
  ];
  for (const path of paths) assert.deepEqual(await snapshot(await ask(path)), expected, path);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    for (const path of [`/p/${ID}/~play/`, `/p/${ID}/~step/`]) {
      assert.deepEqual(await snapshot(await ask(path, { method })), expected, `${method} ${path}`);
    }
  }
  const expired = await snapshot(await ask(`/p/${ID}/`, { now: Date.parse(EXPIRES) }));
  for (const path of [`/p/${ID}/~play/`, `/p/${ID}/~step/`]) {
    assert.deepEqual(await snapshot(await ask(path, { now: Date.parse(EXPIRES) })), expired, path);
  }
});

test('a broken config in an old folder is shown, not thrown', async () => {
  const { ask } = setup({ configText: '{' });
  const panel = await ask(`/p/${ID}/~play/`);
  assert.equal(panel.status, 200);
  assert.match(await panel.text(), /playroom-play\.json: not JSON/);
  const step = await ask(`/p/${ID}/~step/`);
  assert.equal(step.status, 200);
});

test('play size defaults to portrait and accepts either viewport', () => {
  assert.equal(parsePlayConfig('{}').size, '390x844');
  for (const size of ['390x844', '844x390']) {
    assert.equal(parsePlayConfig(JSON.stringify({ size })).size, size);
  }
});

test('play config checks hold, wheel, release and limits', () => {
  assert.deepEqual(parsePlayConfig(JSON.stringify(config)), {
    readyAfterMs: 1200,
    size: '390x844',
    controls: {
      가속: { hold: { x: 0.75, y: 0.75 } },
      핸들: {
        wheel: { centre: { x: 0.25, y: 0.75 }, radius: 0.15, startAngle: 0 },
        release: '핸들 놓기',
      },
    },
  });
  assert.deepEqual(parsePlayConfig('{}'), { readyAfterMs: 3000, size: '390x844', controls: {} });
  const proto = parsePlayConfig('{"controls":{"__proto__":{"hold":{"x":0.5,"y":0.5}}}}');
  assert.deepEqual(Object.keys(proto.controls), ['__proto__']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(proto.controls, '__proto__').value, { hold: { x: 0.5, y: 0.5 } });
  const bad = [
    JSON.stringify({ readyAfterMs: null }),
    '[]',
    '{"unknown":1}',
    '{"readyAfterMs":-1}',
    '{"readyAfterMs":1.5}',
    '{"controls":[]}',
    '{"controls":{"누르기":{"hold":{"x":0,"y":0}}}}',
    '{"controls":{"x":{"hold":{"x":0.5,"y":2}}}}',
    '{"controls":{"x":{"hold":{"x":0.5,"y":0.5},"wheel":{"centre":{"x":0.5,"y":0.5},"radius":0.2,"startAngle":0}}}}',
    '{"controls":{"x":{"wheel":{"centre":{"x":0.5,"y":0.5},"radius":0,"startAngle":0}}}}',
    '{"controls":{"x":{"wheel":{"centre":{"x":0.5,"y":0.5},"radius":0.2}}}}',
    '{"controls":{"x":{"wheel":{"centre":{"x":0.5,"y":0.5},"radius":0.2,"startAngle":0},"release":"누르기"}}}',
    '{"controls":{"x":{"wheel":{"centre":{"x":0.5,"y":0.5},"radius":0.2,"startAngle":0}},"y":{"wheel":{"centre":{"x":0.5,"y":0.5},"radius":0.2,"startAngle":0},"release":"x 놓기"}}}',
  ];
  for (const text of bad) assert.throws(() => parsePlayConfig(text), PlayConfigError, text);
});

async function makeFolder(entries) {
  const dir = await mkdtemp(join(scratch, 'folder-'));
  await mkdir(dir, { recursive: true });
  for (const [path, body] of Object.entries(entries)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  return dir;
}

test('put refuses top-level ~play and ~step, files or folders', async () => {
  for (const name of ['~play', '~step']) {
    for (const entries of [
      { 'index.html': 'x', [name]: 'x' },
      { 'index.html': 'x', [`${name}/a.txt`]: 'x' },
    ]) {
      const bucket = new FakeBucket();
      const result = await runCommand(['put', await makeFolder(entries), '--title', 't'], {
        env: ENV,
        out: () => {},
        err: () => {},
        now: () => NOW,
        sleep: async () => {},
        createStore: () => bucket.store,
      });
      assert.equal(result, 1, name);
      assert.equal(bucket.log.filter((line) => line.startsWith('put ')).length, 0, name);
    }
  }
  const nested = await makeFolder({ 'index.html': 'x', 'sub/~play.txt': 'allowed' });
  const bucket = new FakeBucket();
  const out = [];
  const result = await runCommand(['put', nested, '--title', 't', '--dry-run'], {
    env: ENV,
    out: (line) => out.push(line),
    err: () => {},
    now: () => NOW,
    sleep: async () => {},
    createStore: () => bucket.store,
  });
  assert.equal(result, 0, out.join('\n'));
});

test('put refuses a malformed playroom-play.json before any upload', async () => {
  const bad = [
    '{',
    '[]',
    JSON.stringify({ readyAfterMs: -1 }),
    JSON.stringify({ readyAfterMs: '3s' }),
    '{"size":"844x391"}',
    '{"size":null}',
    '{"size":[844,390]}',
    JSON.stringify({ controls: { x: { hold: { x: 2, y: 0 } } } }),
    JSON.stringify({ controls: { x: { wheel: { centre: { x: 0.5, y: 0.5 }, radius: 0, startAngle: 0 } } } }),
  ];
  for (const text of bad) {
    const dir = await makeFolder({ 'index.html': 'x', [PLAY_CONFIG_FILE]: text });
    const bucket = new FakeBucket();
    const output = [];
    const code = await runCommand(['put', dir, '--title', 't'], {
      env: ENV,
      out: (line) => output.push(line),
      err: (line) => output.push(line),
      now: () => NOW,
      sleep: async () => {},
      createStore: () => bucket.store,
    });
    assert.equal(code, 1, text);
    assert.equal(bucket.log.filter((line) => line.startsWith('put ')).length, 0, text);
    assert.match(output.join('\n'), /playroom-play\.json/);
    const dryCode = await runCommand(['put', dir, '--title', 't', '--dry-run'], {
      env: ENV,
      out: () => {},
      err: () => {},
      now: () => NOW,
      sleep: async () => {},
      createStore: () => bucket.store,
    });
    assert.equal(dryCode, 1, text);
  }
});
