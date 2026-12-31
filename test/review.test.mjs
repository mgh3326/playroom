import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../lib/commands.mjs';
import { LOG_PREFIX, logKey, metaKey } from '../src/shared.js';
import { handle } from '../src/worker.js';
import { FakeBucket } from './fake-bucket.mjs';

const ORIGIN = 'https://example.test';
const ENV = { CLOUDFLARE_API_TOKEN: 'token-for-tests', CLOUDFLARE_ACCOUNT_ID: 'account-for-tests', PLAYROOM_ORIGIN: ORIGIN };
const NOW = Date.parse('2026-03-01T10:00:00.000Z');
const DAY = 86_400_000;
const EXAMPLE = fileURLToPath(new URL('../example/spec.json', import.meta.url));

const scratch = await mkdtemp(join(tmpdir(), 'playroom-review-'));
after(() => rm(scratch, { recursive: true, force: true }));

async function cli(argv, { bucket = new FakeBucket(), now = NOW } = {}) {
  const out = [];
  const err = [];
  const code = await run(argv, {
    env: ENV,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    now: () => now,
    sleep: async () => {},
    createStore: () => bucket.store,
  });
  return { code, out, err, bucket, text: [...out, ...err].join('\n') };
}

let count = 0;
const fresh = () => join(scratch, `n${(count += 1)}`);

const FRAMES = Array.from({ length: 8 }, (_, i) => `f${i}.png`);
const VALID = () => ({
  title: 'T',
  language: 'en',
  items: [
    { type: 'pair', question: 'q', before: 'a.png', after: 'b.png' },
    { type: 'film', question: 'q', file: 'c.mp4', marks: [2, 0.5] },
    { type: 'turn', question: 'q', frames: FRAMES },
    { type: 'still', question: 'q', file: 'a.png' },
    { type: 'link', question: 'q', url: 'https://example.com/game' },
  ],
});

/** A spec folder with the files VALID names. `spec` may be any text or value. */
async function specFolder(spec) {
  const dir = fresh();
  await mkdir(join(dir, 'sub'), { recursive: true });
  for (const name of ['a.png', 'b.png', 'c.mp4', ...FRAMES, 'sub/d.png', '.hidden.png', 'e.txt']) {
    await writeFile(join(dir, name), name);
  }
  await writeFile(join(scratch, 'outside.png'), 'outside');
  await symlink('a.png', join(dir, 'link.png'));
  await symlink(scratch, join(dir, 'away'));
  const path = join(dir, 'spec.json');
  await writeFile(path, typeof spec === 'string' ? spec : JSON.stringify(spec));
  return { dir, path };
}

const change = (edit) => {
  const spec = VALID();
  edit(spec, spec.items);
  return spec;
};

test('every broken spec is refused with its reason, and nothing is written', async () => {
  const cases = [
    ['{', /not JSON/],
    ['[]', /must be a JSON object/],
    [change((s) => (s.extra = 1)), /spec: unknown field "extra"/],
    [change((s) => delete s.title), /spec: title is missing/],
    [change((s) => (s.title = '   ')), /title is missing/],
    [change((s) => (s.title = 'a'.repeat(101))), /title has more than 100 letters/],
    [change((s) => (s.language = 'fr')), /language must be "ko" or "en"/],
    [change((s) => delete s.language), /language/],
    [change((s) => (s.task = 0)), /task must be a whole number/],
    [change((s) => (s.task = '12')), /task must be/],
    [change((s) => (s.task = 1.5)), /task must be/],
    [change((s) => (s.items = [])), /items must list 1 to 100/],
    [change((s) => (s.items = {})), /items must list/],
    [change((s) => (s.items = Array(101).fill(s.items[4]))), /items must list/],
    [change((s, items) => (items[0] = null)), /item 1: not an object/],
    [change((s, items) => (items[0].type = 'slides')), /item 1: type must be one of pair, film, turn, still, link/],
    [change((s, items) => (items[3].marks = [])), /item 4: unknown field "marks"/],
    [change((s, items) => delete items[4].question), /item 5: question is missing/],
    [change((s, items) => (items[0].question = '가'.repeat(61))), /question has more than 60 letters/],
    [change((s, items) => delete items[0].after), /item 1: a file name is missing/],
    [change((s, items) => (items[3].file = 5)), /item 4: a file name is missing/],
    [change((s, items) => (items[3].file = join(scratch, 'outside.png'))), /inside the spec's folder/],
    [change((s, items) => (items[3].file = '../outside.png')), /inside the spec's folder/],
    [change((s, items) => (items[3].file = 'sub/../a.png')), /inside the spec's folder/],
    [change((s, items) => (items[3].file = '.hidden.png')), /without dot files/],
    [change((s, items) => (items[3].file = 'e.txt')), /must be one of .*\.png/],
    [change((s, items) => (items[1].file = 'a.png')), /must be one of .*\.mp4/],
    [change((s, items) => (items[3].file = 'no.png')), /no such file: no\.png/],
    [change((s, items) => (items[3].file = 'link.png')), /not a regular file/],
    [change((s, items) => (items[3].file = 'away/outside.png')), /leads outside/],
    [change((s, items) => (items[1].marks = 3)), /item 2: marks must be/],
    [change((s, items) => (items[1].marks = ['1'])), /marks must be/],
    [change((s, items) => (items[1].marks = [-1])), /marks must be/],
    [change((s, items) => (items[1].marks = Array(21).fill(1))), /marks must be/],
    [change((s, items) => (items[2].frames = FRAMES.slice(1))), /frames must list 8 to 36/],
    [change((s, items) => (items[2].frames = Array(37).fill('a.png'))), /frames must list 8 to 36/],
    [change((s, items) => delete items[2].frames), /frames must list/],
    [change((s, items) => (items[2].frames = [...FRAMES, 'no.png'])), /item 3: no such file/],
    ...[undefined, 'http://example.com/', 'javascript:alert(1)', '//example.com/', 'game/', 'https://', 'https://a b/'].map(
      (url) => [change((s, items) => (items[4].url = url)), /item 5: url must start with https:\/\/ or \/p\//],
    ),
  ];
  for (const [spec, reason] of cases) {
    const { path } = await specFolder(spec);
    const out = fresh();
    const result = await cli(['review', path, '-o', out]);
    assert.equal(result.code, 1, String(reason));
    assert.match(result.err.join('\n'), reason);
    await assert.rejects(readdir(out), { code: 'ENOENT' });
  }
});

test('a spec, a picture too large and a folder too large are refused', async () => {
  assert.match((await cli(['review', join(scratch, 'none.json'), '-o', fresh()])).text, /cannot read the spec/);
  const big = await specFolder(VALID());
  await truncate(join(big.dir, 'a.png'), 100_000_001);
  assert.match((await cli(['review', big.path, '-o', fresh()])).text, /item 1: file above 100\.0 MB/);
  const heavy = await specFolder(VALID());
  for (const name of ['a.png', 'b.png', 'c.mp4']) await truncate(join(heavy.dir, name), 90_000_000);
  await truncate(join(heavy.dir, 'f0.png'), 90_000_000);
  assert.match((await cli(['review', heavy.path, '-o', fresh()])).text, /above 300\.0 MB in total/);
});

test('review never writes over something that is there', async () => {
  const { path, dir } = await specFolder(VALID());
  assert.match((await cli(['review', path, '-o', dir])).text, /is not empty/);
  assert.match((await cli(['review', path, '-o', path])).text, /not a folder/);
  assert.equal((await cli(['review', path])).code, 2);
  assert.equal((await cli(['review', '-o', fresh()])).code, 2);
});

test('the built page holds everything it needs and shows HTML as text', async () => {
  const { path } = await specFolder(
    change((s, items) => {
      s.title = '<b>title</b> & "x"';
      s.task = 41;
      items[0].question = '<img src=x onerror=alert(1)>';
    }),
  );
  const out = fresh();
  const result = await cli(['review', path, '-o', out]);
  assert.equal(result.code, 0, result.text);
  assert.deepEqual((await readdir(out)).sort(), ['app.js', 'index.html', 'media', 'playroom-review.json', 'style.css']);
  const html = await readFile(join(out, 'index.html'), 'utf8');
  assert.match(html, /<title>&lt;b&gt;title&lt;\/b&gt; &amp; &quot;x&quot;<\/title>/);
  assert.match(html, /<h2>&lt;img src=x onerror=alert\(1\)&gt;<\/h2>/);
  assert.doesNotMatch(html, /<b>title|<img src=x/);
  assert.doesNotMatch(html, /41/);
  // Only the first picture loads by itself; all others wait for their turn.
  assert.deepEqual([...html.matchAll(/ src="([^"]+)"/g)].map((m) => m[1]), ['app.js', 'media/1-before.png']);
  const loaded = [...html.matchAll(/data-src="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(loaded.length, 11);
  for (const file of loaded) await readFile(join(out, file));
  assert.match(html, /data-t="0.5">0:00\.5<\/button><button[^>]+data-t="2">/);
  // Nothing is fetched from another host: the one outside address is a link to tap.
  for (const file of ['index.html', 'app.js', 'style.css']) {
    const text = await readFile(join(out, file), 'utf8');
    assert.deepEqual(text.match(/https?:\/\/[^"' )]+/g) ?? [], file === 'index.html' ? ['https://example.com/game'] : []);
  }
  assert.deepEqual(JSON.parse(await readFile(join(out, 'playroom-review.json'))), { notes: { items: 5, task: 41 } });
});

test('the example builds, uploads and takes a note', async () => {
  const out = fresh();
  assert.equal((await cli(['review', EXAMPLE, '-o', out])).code, 0);
  const dry = await cli(['put', out, '--title', 'x', '--dry-run']);
  assert.match(dry.text, /takes notes on 5 item\(s\)/);
  assert.doesNotMatch(dry.text, /playroom-review\.json/);

  const put = await cli(['put', out, '--title', 'x']);
  assert.equal(put.code, 0, put.text);
  const id = put.out.at(-1).split('/').at(-2);
  const meta = JSON.parse(put.bucket.objects.get(metaKey(id)));
  assert.deepEqual(meta.notes, { items: 5, task: null });
  assert.equal(meta.files.some((file) => file.path === 'playroom-review.json'), false);
  assert.equal(put.bucket.objects.has(`p/${id}/files/playroom-review.json`), false);

  const answer = await handle(
    new Request(`${ORIGIN}/p/${id}/notes`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'a'.repeat(26), item: 5, choice: 'good' }),
    }),
    { BUCKET: put.bucket.binding },
    () => NOW,
  );
  assert.equal(answer.status, 200);
  // The end date can move and the page keeps taking notes.
  await cli(['extend', id, '--days', '1'], { bucket: put.bucket });
  assert.deepEqual(JSON.parse(put.bucket.objects.get(metaKey(id))).notes, { items: 5, task: null });
});

test('a marker that review did not write is refused', async () => {
  const dir = fresh();
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.html'), 'x');
  await writeFile(join(dir, 'playroom-review.json'), '{"notes":{"items":0}}');
  assert.match((await cli(['put', dir, '--title', 't'])).text, /build the folder again/);
});

const A = 'a'.repeat(26);
const B = 'b'.repeat(26);

/** Log entries numbered from 1: [page, days old, text]. */
function withNotes(entries, bucket = new FakeBucket()) {
  entries.forEach(([page, age, text], index) => {
    bucket.set(
      logKey(index + 1),
      JSON.stringify({
        id: `id${index + 1}`,
        task: page === A ? 9 : null,
        page,
        item: 2,
        where: index ? null : { x: 0.5, y: 0.25 },
        text,
        choice: 'fix',
        at: new Date(NOW - age * DAY).toISOString(),
      }),
    );
  });
  return bucket;
}

const logged = (bucket) => [...bucket.objects.keys()].filter((key) => key.startsWith(LOG_PREFIX)).sort();

test('notes prints them in order, for one page or all, after a cursor', async () => {
  const bucket = withNotes([[A, 3, 'first'], [B, 2, 'second'], [A, 1, 'third']]);
  const all = await cli(['notes'], { bucket });
  assert.equal(all.code, 0, all.text);
  assert.equal(all.out.length, 4);
  assert.match(all.out[0], new RegExp(`^2026-02-26T10:00:00\\.000Z  ${A}  task 9  item 2  fix  0\\.5,0\\.25  first$`));
  assert.match(all.out[1], / {2}- {2}item 2 {2}fix {2}- {2}second$/);
  assert.equal(all.out[3], 'next 3');

  const one = await cli(['notes', A, '--after', '1', '--json'], { bucket });
  const { notes, next } = JSON.parse(one.out.join(''));
  assert.deepEqual([notes.map((note) => note.id), next], [['id3'], '3']);
  assert.deepEqual(Object.keys(notes[0]), ['id', 'task', 'page', 'item', 'where', 'text', 'choice', 'at']);

  assert.deepEqual((await cli(['notes', '--after', '3'], { bucket })).out, ['no notes', 'next 3']);
  assert.match((await cli(['notes', '--after', 'x'], { bucket })).text, /--after takes/);
  assert.equal((await cli(['notes', 'not-an-id'], { bucket })).code, 1);
});

test('a note cannot steer the terminal that prints it, and HTML stays text', async () => {
  const text = '<b>bold</b>\u001b]0;title\u0007\u009b31m\nnext\u202e';
  const bucket = withNotes([[A, 1, text]]);
  for (const argv of [['notes'], ['notes', '--json']]) {
    const printed = (await cli(argv, { bucket })).out.join('\n');
    assert.match(printed, /<b>bold<\/b>/);
    assert.doesNotMatch(printed.replaceAll('\n', ' '), /[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
  }
  const json = JSON.parse((await cli(['notes', '--json'], { bucket })).out.join(''));
  assert.equal(json.notes[0].text, text);
});

test('rm takes only the notes of its page that are 30 days old', async () => {
  const bucket = withNotes([[B, 45, 'b old'], [A, 40, 'a old'], [A, 30, 'a 30 days'], [A, 29, 'a young'], [B, 1, 'b young']]);
  bucket.addFolder(A, { 'index.html': 'a' });
  const result = await cli(['rm', A], { bucket });
  assert.equal(result.code, 0, result.text);
  assert.match(result.text, /removed 2 note\(s\) older than 30 days/);
  assert.deepEqual(logged(bucket), [1, 4, 5].map(logKey));
});

test('prune takes old notes of pages that are gone, and keeps the numbering', async () => {
  const gone = 'c'.repeat(26);
  const bucket = withNotes([[gone, 50, 'x'], [B, 45, 'live page'], [A, 40, 'expired page'], [gone, 35, 'last']]);
  bucket.addFolder(A, { 'index.html': 'a' }, { expires: new Date(NOW - DAY).toISOString() });
  bucket.addFolder(B, { 'index.html': 'b' }, { expires: new Date(NOW + DAY).toISOString() });

  const dry = await cli(['prune', '--dry-run'], { bucket });
  assert.match(dry.text, /would remove 3 note\(s\)/);
  assert.equal(logged(bucket).length, 4);

  const result = await cli(['prune'], { bucket });
  assert.match(result.text, /removed 3 note\(s\) older than 30 days/);
  // The live page keeps its note; the newest number stays, with nothing in it.
  assert.deepEqual(logged(bucket), [2, 4].map(logKey));
  assert.equal(bucket.objects.get(logKey(4)).toString(), '{"removed":true}');
  assert.deepEqual((await cli(['notes'], { bucket })).out.at(-1), 'next 2');

  // Nothing more to do, and the next note is numbered above the marker.
  assert.doesNotMatch((await cli(['prune'], { bucket })).text, /note/);
  bucket.addFolder(B, { 'index.html': 'b' }, { expires: new Date(NOW + DAY).toISOString() });
  bucket.set(metaKey(B), JSON.stringify({ ...JSON.parse(bucket.objects.get(metaKey(B))), notes: { items: 1, task: null } }));
  const answer = await handle(
    new Request(`${ORIGIN}/p/${B}/notes`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'a'.repeat(26), item: 1, choice: 'good' }),
    }),
    { BUCKET: bucket.binding },
    () => NOW,
  );
  assert.equal(answer.status, 200);
  assert.deepEqual(logged(bucket), [2, 4, 5].map(logKey));
});
