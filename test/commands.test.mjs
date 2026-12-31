import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { newId, run } from '../lib/commands.mjs';
import { describe } from '../lib/folder.mjs';
import { restStore } from '../lib/r2.mjs';
import { ID_ALPHABET, isId, metaKey } from '../src/shared.js';
import { handle } from '../src/worker.js';
import { FakeBucket } from './fake-bucket.mjs';
import { DATA, WASM, writeUnityLikeBuild } from './unity-like.mjs';

const TOKEN = 'token-SECRET-0123456789';
const ACCOUNT = 'account-SECRET-9876543210';
const ORIGIN = 'https://example.test';
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, PLAYROOM_ORIGIN: ORIGIN };
const NOW = Date.parse('2026-03-01T10:00:00.000Z');
const DAY = 86_400_000;

const scratch = await mkdtemp(join(tmpdir(), 'playroom-test-'));
after(() => rm(scratch, { recursive: true, force: true }));

let folders = 0;
async function folder(files = { 'index.html': '<p>hi</p>' }) {
  folders += 1;
  const dir = join(scratch, `folder-${folders}`);
  await mkdir(dir, { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  return dir;
}

async function cli(argv, { bucket = new FakeBucket(), env = ENV, now = NOW, createStore } = {}) {
  const out = [];
  const err = [];
  const sleeps = [];
  const code = await run(argv, {
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    now: () => now,
    sleep: async (ms) => sleeps.push(ms),
    createStore: createStore ?? (() => bucket.store),
  });
  return { code, out, err, sleeps, bucket, text: [...out, ...err].join('\n') };
}

const idFrom = (result) => result.out.at(-1).split('/').at(-2);

const get = (bucket, path, now = NOW) =>
  handle(new Request(`${ORIGIN}${path}`), { BUCKET: bucket.binding }, () => now);

test('ids are 26 characters without 0 1 l o', () => {
  assert.equal(ID_ALPHABET.length, 32);
  assert.doesNotMatch(ID_ALPHABET, /[01loA-Z]/);
  const ids = new Set(Array.from({ length: 500 }, newId));
  assert.equal(ids.size, 500);
  for (const id of ids) assert.ok(isId(id), id);
});

test('names get their type, and only Unity files are marked compressed', () => {
  assert.deepEqual(describe('a.wasm.br'), { type: 'application/wasm', encoding: 'br' });
  assert.deepEqual(describe('a.data.br'), { type: 'application/octet-stream', encoding: 'br' });
  assert.deepEqual(describe('a.framework.js.gz'), { type: 'text/javascript; charset=utf-8', encoding: 'gzip' });
  assert.deepEqual(describe('a.symbols.json.br'), { type: 'application/json', encoding: 'br' });
  assert.deepEqual(describe('source.tar.gz'), { type: 'application/gzip', encoding: null });
  assert.deepEqual(describe('Film.MP4'), { type: 'video/mp4', encoding: null });
  assert.deepEqual(describe('unknown.bin'), { type: 'application/octet-stream', encoding: null });
});

test('put uploads a Unity-like build that the worker then serves', async () => {
  const dir = join(scratch, 'unity');
  await writeUnityLikeBuild(dir);
  const result = await cli(['put', dir, '--title', 'Demo build']);
  assert.equal(result.code, 0, result.text);
  const id = idFrom(result);
  assert.ok(isId(id));
  assert.equal(result.out.at(-1), `${ORIGIN}/p/${id}/`);

  const puts = result.bucket.log.filter((line) => line.startsWith('put '));
  assert.equal(puts.at(-1), `put ${metaKey(id)}`, 'meta.json is written last');
  const meta = JSON.parse(result.bucket.objects.get(metaKey(id)));
  assert.equal(meta.title, 'Demo build');
  assert.equal(meta.created, '2026-03-01T10:00:00.000Z');
  assert.equal(meta.expires, '2026-03-15T10:00:00.000Z');
  assert.equal(meta.files.length, 6);
  for (const file of meta.files) {
    const response = await get(result.bucket, `/p/${id}/${file.path}`);
    assert.equal(response.status, 200, file.path);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, file.size);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    assert.equal(response.headers.get('content-encoding'), file.encoding);
    if (file.path.endsWith('.data.br')) assert.deepEqual(brotliDecompressSync(bytes), DATA);
    if (file.path.endsWith('.wasm.br')) assert.deepEqual(brotliDecompressSync(bytes), WASM);
  }
});

test('put --days takes 1 to 60', async () => {
  const dir = await folder();
  for (const days of [1, 60]) {
    const result = await cli(['put', dir, '--title', 't', '--days', String(days)]);
    const meta = JSON.parse(result.bucket.objects.get(metaKey(idFrom(result))));
    assert.equal(Date.parse(meta.expires), NOW + days * DAY);
  }
  for (const days of ['0', '61', '1.5', '-1', 'ten', '']) {
    const result = await cli(['put', dir, '--title', 't', `--days=${days}`]);
    assert.equal(result.code, 1, days);
    assert.match(result.text, /from 1 to 60/);
    assert.equal(result.bucket.log.length, 0);
  }
});

async function refused(argv, message, options) {
  const result = await cli(argv, options);
  assert.notEqual(result.code, 0, `${argv.join(' ')} was accepted`);
  assert.match(result.text, message);
  assert.equal(result.bucket.log.filter((line) => line.startsWith('put ')).length, 0);
  return result;
}

test('put refuses a missing folder, title or index.html', async () => {
  const dir = await folder();
  await refused(['put', '--title', 't'], /needs one folder/);
  await refused(['put', join(scratch, 'nowhere'), '--title', 't'], /not a folder/);
  await refused(['put', join(dir, 'index.html'), '--title', 't'], /not a folder/);
  await refused(['put', dir], /needs --title/);
  await refused(['put', dir, '--title', '  '], /needs --title/);
  await refused(['put', await folder({ 'sub/index.html': 'x' }), '--title', 't'], /needs an index\.html/);
  await refused(['put', dir, '--title', 't', '--unknown'], /unknown/i);
});

test('put refuses links, dot files and names with ".."', async () => {
  const linked = await folder();
  await symlink(join(linked, 'index.html'), join(linked, 'copy.html'));
  await refused(['put', linked, '--title', 't'], /links are not uploaded: copy\.html/);

  const linkedDir = await folder();
  await symlink(await folder(), join(linkedDir, 'more'));
  await refused(['put', linkedDir, '--title', 't'], /links are not uploaded: more/);

  for (const path of ['.env', '.well-known/a', 'sub/.DS_Store']) {
    const dir = await folder({ 'index.html': 'x', [path]: 'x' });
    await refused(['put', dir, '--title', 't'], /dot files are not uploaded/);
  }
  for (const path of ['a..b.txt', 'sub../a.txt']) {
    const dir = await folder({ 'index.html': 'x', [path]: 'x' });
    await refused(['put', dir, '--title', 't'], /names with "\.\."/);
  }
});

test('put refuses more than 2,000 files', async () => {
  const dir = await folder();
  await Promise.all(Array.from({ length: 1999 }, (_, index) => writeFile(join(dir, `${index}.txt`), '')));
  const atLimit = await cli(['put', dir, '--title', 't', '--dry-run']);
  assert.equal(atLimit.code, 0, atLimit.err.join('\n'));
  await writeFile(join(dir, 'one-more.txt'), '');
  await refused(['put', dir, '--title', 't'], /more than 2000 files/);
});

test('put refuses a file above 100 MB and a folder above 300 MB', async () => {
  // Sparse files: the size is real to stat, the disk stays empty.
  const sized = async (sizes) => {
    const dir = await folder({ 'index.html': '' });
    for (const [index, size] of sizes.entries()) {
      await writeFile(join(dir, `big-${index}`), '');
      await truncate(join(dir, `big-${index}`), size);
    }
    return dir;
  };
  const dry = async (sizes) => (await cli(['put', await sized(sizes), '--title', 't', '--dry-run'])).code;
  assert.equal(await dry([100_000_000]), 0);
  assert.equal(await dry([100_000_000, 100_000_000, 100_000_000]), 0);
  await refused(['put', await sized([100_000_001]), '--title', 't'], /file above 100\.0 MB: big-0/);
  await refused(
    ['put', await sized([100_000_000, 100_000_000, 100_000_000, 1]), '--title', 't'],
    /folder above 300\.0 MB/,
  );
});

test('put --dry-run needs no settings and touches no storage', async () => {
  const result = await cli(['put', await folder(), '--title', 't', '--dry-run'], { env: {} });
  assert.equal(result.code, 0);
  assert.match(result.text, /index\.html/);
  assert.match(result.text, /Nothing was uploaded/);
  assert.equal(result.bucket.log.length, 0);
});

test('put refuses before any upload when a setting is missing or unusable', async () => {
  const dir = await folder();
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'PLAYROOM_ORIGIN']) {
    await refused(['put', dir, '--title', 't'], new RegExp(`set ${name}`), { env: { ...ENV, [name]: '' } });
  }
  await refused(['put', dir, '--title', 't'], /set PLAYROOM_ORIGIN/, { env: { ...ENV, PLAYROOM_ORIGIN: 'nonsense' } });
  const bad = await refused(['put', dir, '--title', 't'], /cannot be used/, {
    env: { ...ENV, CLOUDFLARE_API_TOKEN: `${TOKEN}\nsecond-line` },
  });
  assert.doesNotMatch(bad.text, /SECRET/);
});

test('the bucket name comes from PLAYROOM_BUCKET', async () => {
  const names = [];
  const bucket = new FakeBucket();
  const createStore = (config) => (names.push(config.bucket), bucket.store);
  await cli(['size'], { bucket, createStore });
  await cli(['size'], { bucket, createStore, env: { ...ENV, PLAYROOM_BUCKET: 'other-bucket' } });
  assert.deepEqual(names, ['playroom', 'other-bucket']);
});

test('put tries a failed upload three times', async () => {
  const dir = await folder();
  const bucket = new FakeBucket();
  let failures = 2;
  bucket.fail = (action, key) => action === 'put' && key.endsWith('index.html') && failures-- > 0 && new Error('flaky');
  const result = await cli(['put', dir, '--title', 't'], { bucket });
  assert.equal(result.code, 0, result.text);
  assert.equal(bucket.log.filter((line) => line.startsWith('put ') && line.endsWith('index.html')).length, 3);
  assert.deepEqual(result.sleeps, [500, 1500]);
});

test('retries wait as long as the service asks', async () => {
  const bucket = new FakeBucket();
  let failures = 1;
  bucket.fail = () => failures-- > 0 && Object.assign(new Error('slow down'), { retryAfter: 7 });
  const result = await cli(['size'], { bucket });
  assert.equal(result.code, 0);
  assert.deepEqual(result.sleeps, [7000]);
});

test('put uploads four at a time', async () => {
  const files = { 'index.html': 'x' };
  for (let index = 0; index < 12; index += 1) files[`${index}.txt`] = 'x';
  const bucket = new FakeBucket();
  let running = 0;
  let most = 0;
  const createStore = () => ({
    ...bucket.store,
    put: async (key, body) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await bucket.store.put(key, body);
      running -= 1;
    },
  });
  const result = await cli(['put', await folder(files), '--title', 't'], { bucket, createStore });
  assert.equal(result.code, 0, result.text);
  assert.equal(most, 4);
});

test('a put that breaks off leaves nothing visible and nothing stored', async () => {
  const files = { 'index.html': 'x' };
  for (let index = 0; index < 12; index += 1) files[`${index}.txt`] = 'x';
  const dir = await folder(files);
  for (const broken of ['/files/5.txt', '/meta.json']) {
    const bucket = new FakeBucket();
    bucket.fail = (action, key) => action === 'put' && key.endsWith(broken) && new Error('connection lost');
    const result = await cli(['put', dir, '--title', 't'], { bucket });
    assert.equal(result.code, 1);
    assert.match(result.text, /connection lost/);
    assert.doesNotMatch(result.text, /example\.test\/p\//);
    assert.equal(bucket.objects.size, 0, broken);
  }
});

test('a put whose meta.json arrived but whose answer was lost is taken back', async () => {
  const bucket = new FakeBucket();
  const createStore = () => ({
    ...bucket.store,
    put: async (key, body) => {
      await bucket.store.put(key, body);
      if (key.endsWith('meta.json')) throw new Error('answer lost');
    },
  });
  const result = await cli(['put', await folder(), '--title', 't'], { bucket, createStore });
  assert.equal(result.code, 1);
  assert.equal(bucket.objects.size, 0);
});

test('when the cleanup fails too, the folder stays invisible and rm removes it', async () => {
  const dir = await folder({ 'index.html': 'x', 'a.txt': 'a', 'b.txt': 'b' });
  const bucket = new FakeBucket();
  bucket.fail = (action, key) =>
    (action === 'put' && key.endsWith('b.txt') && new Error('down')) ||
    (action === 'delete' && key.endsWith('a.txt') && new Error('down'));
  const result = await cli(['put', dir, '--title', 't'], { bucket });
  assert.equal(result.code, 1);
  const id = /rm ([a-z0-9]{26})/.exec(result.text)[1];
  assert.deepEqual([...bucket.objects.keys()], [`p/${id}/files/a.txt`], 'every other delete was still tried');
  assert.equal((await get(bucket, `/p/${id}/a.txt`)).status, 404);

  bucket.fail = () => null;
  assert.match((await cli(['list'], { bucket })).text, new RegExp(`${id}  incomplete`));
  assert.equal((await cli(['rm', id], { bucket })).code, 0);
  assert.equal(bucket.objects.size, 0);
});

const id = (letter) => letter.repeat(26);
const at = (days) => new Date(NOW + days * DAY).toISOString();

function stocked() {
  const bucket = new FakeBucket();
  bucket.addFolder(id('a'), { 'index.html': 'live' }, { title: 'Live one', expires: at(5) });
  bucket.addFolder(id('b'), { 'index.html': 'old' }, { title: 'Old one', expires: at(-1) });
  bucket.addFolder(id('c'), { 'index.html': 'now' }, { title: 'Ends now', expires: at(0) });
  bucket.set(`p/${id('d')}/files/index.html`, 'unfinished');
  bucket.set('unrelated.txt', 'not ours');
  return bucket;
}

test('put refuses to take the bucket above 2 GB and says what to remove', async () => {
  const dir = await folder({ 'index.html': 'x'.repeat(1000) });
  const bucket = stocked();
  bucket.objects.set(`p/${id('a')}/files/big`, { size: 1_999_999_000 });
  const result = await refused(['put', dir, '--title', 't'], /more than 2\.00 GB/, { bucket });
  assert.match(result.text, /Remove these first/);
  // Unfinished and expired folders are named before a live one.
  const named = [...result.text.matchAll(/^ {2}([a-z]{26})/gm)].map((match) => match[1]);
  assert.deepEqual(named, [id('d'), id('b'), id('c'), id('a')]);
});

test('the 2 GB limit counts every object, to the byte', async () => {
  const dir = await folder({ 'index.html': 'x' });
  const probe = await cli(['put', dir, '--title', 't']);
  const added = [...probe.bucket.objects.values()].reduce((total, body) => total + body.length, 0);
  for (const [spare, code] of [[0, 0], [-1, 1]]) {
    const bucket = new FakeBucket();
    bucket.objects.set('unrelated', { size: 2_000_000_000 - added - spare * 1 });
    const result = await cli(['put', dir, '--title', 't'], { bucket });
    assert.equal(result.code, code, `spare ${spare}: ${result.text}`);
  }
});

test('list shows each folder and its state', async () => {
  const result = await cli(['list'], { bucket: stocked() });
  assert.equal(result.code, 0);
  assert.equal(result.out.length, 4);
  assert.match(result.out[0], new RegExp(`^${id('d')}  incomplete`));
  assert.match(result.out[1], new RegExp(`^${id('b')}  expired .*Old one$`));
  assert.match(result.out[2], new RegExp(`^${id('c')}  expired .*Ends now$`));
  assert.match(result.out[3], new RegExp(`^${id('a')}  live .*Live one$`));
  assert.deepEqual((await cli(['list'])).out, ['no folders']);
});

test('prune removes only expired folders, meta.json last', async () => {
  const bucket = stocked();
  const kept = [...bucket.objects.keys()].filter((key) => !key.includes(id('b')) && !key.includes(id('c')));
  const dry = await cli(['prune', '--dry-run'], { bucket });
  assert.equal(dry.code, 0);
  assert.equal(dry.out.filter((line) => line.startsWith('would remove')).length, 2);
  assert.equal(bucket.log.filter((line) => line.startsWith('delete ')).length, 0);

  const result = await cli(['prune'], { bucket });
  assert.equal(result.code, 0);
  assert.deepEqual([...bucket.objects.keys()].sort(), kept.sort());
  const deletes = bucket.log.filter((line) => line.startsWith('delete ') && line.includes(id('b')));
  assert.equal(deletes.at(-1), `delete ${metaKey(id('b'))}`);
  assert.match(result.text, /1 incomplete folder/);
});

test('an interrupted prune finds the folder again', async () => {
  const bucket = stocked();
  bucket.fail = (action, key) => action === 'delete' && key === `p/${id('b')}/files/index.html` && new Error('down');
  assert.equal((await cli(['prune'], { bucket })).code, 1);
  assert.ok(bucket.objects.has(metaKey(id('b'))));
  bucket.fail = () => null;
  assert.equal((await cli(['prune'], { bucket })).code, 0);
  assert.equal(bucket.objects.has(metaKey(id('b'))), false);
});

test('rm removes one folder, meta.json first', async () => {
  const bucket = stocked();
  const result = await cli(['rm', id('a')], { bucket });
  assert.equal(result.code, 0, result.text);
  assert.equal(bucket.log.find((line) => line.startsWith('delete ')), `delete ${metaKey(id('a'))}`);
  assert.equal([...bucket.objects.keys()].some((key) => key.includes(id('a'))), false);
  assert.ok(bucket.objects.has(metaKey(id('b'))));
  for (const argument of ['', 'p/', '..', id('a').slice(1), 'A'.repeat(26)]) {
    const refusedRm = await cli(['rm', argument], { bucket: stocked() });
    assert.notEqual(refusedRm.code, 0, argument);
    assert.equal(refusedRm.bucket.log.length, 0);
  }
  assert.match((await cli(['rm', id('e')], { bucket })).text, /no folder/);
});

test('extend moves the date, from today when already over', async () => {
  const bucket = stocked();
  const expiry = (letter) => JSON.parse(bucket.objects.get(metaKey(id(letter)))).expires;
  assert.equal((await cli(['extend', id('a'), '--days', '10'], { bucket })).code, 0);
  assert.equal(expiry('a'), at(15));
  assert.equal((await cli(['extend', id('b'), '--days', '2'], { bucket })).code, 0);
  assert.equal(expiry('b'), at(2));
  assert.equal((await get(bucket, `/p/${id('b')}/`)).status, 200);
});

test('extend refuses more than 60 days ahead, unfinished and broken folders', async () => {
  const bucket = stocked();
  const extend = (target, days) => cli(['extend', target, '--days', days], { bucket });
  assert.equal((await extend(id('a'), '56')).code, 1);
  assert.equal((await extend(id('a'), '55')).code, 0);
  assert.equal((await extend(id('a'), '61')).code, 1);
  assert.match((await extend(id('d'), '1')).text, /no finished folder/);
  bucket.objects.delete(`p/${id('b')}/files/index.html`);
  assert.match((await extend(id('b'), '1')).text, /missing/);
  assert.equal((await cli(['extend', id('a')], { bucket })).code, 2);
});

test('size adds up the whole bucket', async () => {
  const result = await cli(['size'], { bucket: stocked() });
  assert.equal(result.code, 0);
  assert.match(result.out[0], /^\d+(\.\d)? (B|kB) of 2\.00 GB used, 4 folder\(s\)$/);
});

test('a wrong command line prints the usage', async () => {
  for (const argv of [[], ['nope'], ['toString'], ['list', 'x'], ['size', '--all'], ['rm']]) {
    const result = await cli(argv);
    assert.equal(result.code, 2, argv.join(' '));
    assert.match(result.text, /usage:/);
  }
});

test('no output ever holds the token or the account id', async () => {
  const dir = await folder({ 'index.html': 'x', 'a.txt': 'a' });
  const leak = `${TOKEN} ${ACCOUNT} https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/`;
  const answers = {
    'fetch throws': () => {
      throw new TypeError(`failed to fetch ${leak}`, { cause: new Error(leak) });
    },
    'API refuses': () =>
      new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: leak }] }), { status: 403 }),
    'not JSON': () => new Response(leak, { status: 500 }),
    'odd success': () => new Response(leak, { status: 200 }),
  };
  const commands = [
    ['put', dir, '--title', 't'],
    ['list'],
    ['extend', id('a'), '--days', '1'],
    ['rm', id('a')],
    ['prune'],
    ['size'],
  ];
  for (const [name, answer] of Object.entries(answers)) {
    for (const argv of commands) {
      const createStore = (config) => restStore({ ...config, fetch: async () => answer() });
      const result = await cli(argv, { createStore });
      assert.equal(result.code, 1, `${name} ${argv[0]}`);
      assert.doesNotMatch(result.text, /SECRET/, `${name} ${argv[0]}`);
    }
  }
  // Also when a secret reaches a line by another road, such as a title or an argument.
  const bucket = new FakeBucket();
  bucket.addFolder(id('a'), { 'index.html': 'x' }, { title: `${TOKEN} ${ACCOUNT}`, expires: at(1) });
  for (const argv of [['list'], [TOKEN], ['put', join(scratch, ACCOUNT), '--title', 't']]) {
    assert.doesNotMatch((await cli(argv, { bucket })).text, /SECRET/);
  }
});
