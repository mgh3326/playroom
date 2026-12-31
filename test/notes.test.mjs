import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handle } from '../src/worker.js';
import { HEAD_KEY, LOG_PREFIX, logKey, stateKey } from '../src/shared.js';
import { FakeBucket } from './fake-bucket.mjs';

const ID = 'abcdefghijkmnpqrstuvwxyz23';
const ORIGIN = 'https://example.test';
const READ_KEY = 'read-key-for-tests';
const EXPIRES = '2026-06-01T12:00:00.000Z';
const NOW = Date.parse('2026-03-01T10:00:00.000Z');
const HOUR = 3_600_000;
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

const pageId = (n) => `${ID.slice(0, 24)}${ALPHABET[Math.floor(n / 32)]}${ALPHABET[n % 32]}`;
let made = 0;
const newKey = () => `key-${String((made += 1)).padStart(22, '0')}`;

function setup({ task = 7, items = 5, env = {} } = {}) {
  const bucket = new FakeBucket();
  const addPage = (id, notes = { items, task }) => {
    bucket.addFolder(id, { 'index.html': 'page' }, { expires: EXPIRES });
    const key = `p/${id}/meta.json`;
    const meta = JSON.parse(bucket.objects.get(key));
    bucket.set(key, JSON.stringify(notes ? { ...meta, notes } : meta));
  };
  addPage(ID);
  const clock = { now: NOW };
  const environment = () => ({ BUCKET: bucket.binding, NOTES_READ_KEY: READ_KEY, ...env });

  const post = async (body, { id = ID, origin = ORIGIN, type = 'application/json', headers } = {}) => {
    const response = await handle(
      new Request(`${ORIGIN}/p/${id}/notes`, {
        method: 'POST',
        headers: {
          ...(origin === null ? {} : { Origin: origin }),
          ...(type === null ? {} : { 'Content-Type': type }),
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      environment(),
      () => clock.now,
    );
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      id: response.status === 200 ? JSON.parse(text).id : undefined,
    };
  };
  const send = (fields, options) => post({ key: newKey(), item: 1, choice: 'good', ...fields }, options);

  const read = async (query = '', { auth = `Bearer ${READ_KEY}`, method = 'GET' } = {}) => {
    const response = await handle(
      new Request(`${ORIGIN}/notes${query}`, { method, headers: auth ? { Authorization: auth } : {} }),
      environment(),
      () => clock.now,
    );
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: response.status === 200 ? JSON.parse(text) : null };
  };
  const logged = () => [...bucket.objects.keys()].filter((key) => key.startsWith(LOG_PREFIX)).sort();
  return { bucket, addPage, clock, post, send, read, logged };
}

test('a note comes back with the server id and the task from meta.json', async () => {
  const { send, read, clock } = setup({ task: 7 });
  const sent = await send({ item: 2, where: { x: 0.25, y: 1 }, text: 'too dark', choice: 'fix' });
  assert.equal(sent.status, 200);
  assert.match(sent.id, /^[a-z2-9]{26}$/);
  const { body, headers } = await read();
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.deepEqual(body, {
    notes: [
      {
        id: sent.id,
        task: 7,
        page: ID,
        item: 2,
        where: { x: 0.25, y: 1 },
        text: 'too dark',
        choice: 'fix',
        at: new Date(clock.now).toISOString(),
      },
    ],
    next: '1',
  });
});

test('a note can be a choice, words or both, at a spot or a moment', async () => {
  const { post, read } = setup({ task: null });
  for (const body of [
    { key: newKey(), item: 1, choice: 'unsure' },
    { key: newKey(), item: 5, text: 'words alone' },
    { key: newKey(), item: 1, where: { t: 0 }, text: '가'.repeat(500) },
    { key: newKey(), item: 1, where: { x: 0, y: 0 }, choice: 'good' },
  ]) {
    assert.equal((await post(body)).status, 200, JSON.stringify(body));
  }
  const { notes } = (await read()).body;
  assert.deepEqual(notes[0], { ...notes[0], task: null, where: null, text: null, choice: 'unsure' });
  assert.equal(notes[2].text, '가'.repeat(500));
});

test('every field is checked by type and length, and unknown fields are refused', async () => {
  const { post, logged } = setup();
  const good = { key: newKey(), item: 1, choice: 'good' };
  const cases = {
    'not JSON': '{',
    'not an object': '[1]',
    'unknown field': { ...good, extra: 1 },
    'key missing': { item: 1, choice: 'good' },
    'key short': { ...good, key: 'a'.repeat(25) },
    'key long': { ...good, key: 'a'.repeat(27) },
    'key characters': { ...good, key: `${'a'.repeat(25)}/` },
    'key number': { ...good, key: 12 },
    'item missing': { key: good.key, choice: 'good' },
    'item 0': { ...good, item: 0 },
    'item above the page': { ...good, item: 6 },
    'item fraction': { ...good, item: 1.5 },
    'item string': { ...good, item: '1' },
    'where string': { ...good, where: 'here' },
    'where null': { ...good, where: null },
    'where empty': { ...good, where: {} },
    'where half': { ...good, where: { x: 0.5 } },
    'where outside': { ...good, where: { x: 1.01, y: 0 } },
    'where negative': { ...good, where: { x: 0, y: -0.1 } },
    'where both kinds': { ...good, where: { x: 0, y: 0, t: 1 } },
    'where time negative': { ...good, where: { t: -1 } },
    'where time string': { ...good, where: { t: '1' } },
    'text number': { ...good, text: 5 },
    'text long': { ...good, text: 'a'.repeat(501) },
    'choice unknown': { ...good, choice: 'great' },
    'neither text nor choice': { key: good.key, item: 1 },
    'blank text alone': { key: good.key, item: 1, text: '  \n ' },
  };
  for (const [name, body] of Object.entries(cases)) assert.equal((await post(body)).status, 400, name);
  assert.equal((await post(good, { type: 'text/plain' })).status, 415);
  assert.equal((await post(good, { type: null })).status, 415);
  assert.equal(logged().length, 0);
  assert.equal((await post(good)).status, 200);
});

test('the body is at most 2 kB, whatever Content-Length says', async () => {
  const { post } = setup();
  const sized = (bytes) => {
    const body = JSON.stringify({ key: newKey(), item: 1, choice: 'good' });
    return body + ' '.repeat(bytes - body.length);
  };
  assert.equal((await post(sized(2000))).status, 200);
  assert.equal((await post(sized(2001))).status, 413);
  assert.equal((await post(sized(2001), { headers: { 'Content-Length': '10' } })).status, 413);
  assert.equal((await post({ key: newKey(), item: 1, text: '😀'.repeat(500) })).status, 413);
});

test("a sender's own task or id is refused", async () => {
  const { send, logged } = setup();
  for (const fields of [{ task: 1 }, { id: 'mine' }, { page: ID }, { at: EXPIRES }]) {
    assert.equal((await send(fields)).status, 400, JSON.stringify(fields));
  }
  assert.equal(logged().length, 0);
});

test('the same key again changes nothing and answers the same', async () => {
  const { post, read, clock, logged } = setup();
  const body = { key: newKey(), item: 1, text: 'once' };
  const first = await post(body);
  clock.now += 5 * HOUR;
  const again = await post(body);
  const changed = await post({ ...body, text: 'twice', item: 2 });
  for (const answer of [again, changed]) assert.deepEqual([answer.status, answer.text], [200, first.text]);
  assert.equal(logged().length, 1);
  assert.deepEqual((await read()).body.notes.map((note) => note.text), ['once']);
});

test('the same key sent many times at once is one note', async () => {
  const { post, logged } = setup();
  const body = { key: newKey(), item: 1, choice: 'good' };
  const answers = await Promise.all(Array.from({ length: 6 }, () => post(body)));
  assert.equal(new Set(answers.map((answer) => `${answer.status} ${answer.text}`)).size, 1);
  assert.equal(answers[0].status, 200);
  assert.equal(logged().length, 1);
});

test('notes arriving at once are numbered without a gap or a loss', async () => {
  const { send, read, logged } = setup();
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => send({ text: `n${i}` })));
  const stored = answers.filter((answer) => answer.status === 200);
  assert.ok(stored.length >= 2);
  assert.ok(answers.every((answer) => answer.status === 200 || answer.status === 503));
  assert.deepEqual(logged(), stored.map((_, i) => logKey(i + 1)));
  const ids = (await read()).body.notes.map((note) => note.id);
  assert.deepEqual([...ids].sort(), stored.map((answer) => answer.id).sort());
});

test('pages that send at once never take the same number', async () => {
  const { send, read, addPage, logged } = setup();
  const pages = Array.from({ length: 6 }, (_, i) => pageId(i + 1));
  pages.forEach((id) => addPage(id));
  const answers = await Promise.all(pages.map((id) => send({}, { id })));
  assert.deepEqual(answers.map((answer) => answer.status), Array(6).fill(200));
  assert.deepEqual(logged(), pages.map((_, i) => logKey(i + 1)));
  const ids = (await read()).body.notes.map((note) => note.id);
  assert.deepEqual([...ids].sort(), answers.map((answer) => answer.id).sort());
});

test('a note whose writing failed half way is completed by the same key, once', async () => {
  const { bucket, post, read, logged } = setup();
  const body = { key: newKey(), item: 1, text: 'survives' };
  bucket.fail = (action, key) => (action === 'put' && key.startsWith(LOG_PREFIX) ? new Error('storage down') : null);
  const failed = await post(body);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('retry-after'), '2');
  assert.equal(logged().length, 0);
  bucket.fail = () => null;
  const sent = await post(body);
  assert.equal(sent.status, 200);
  assert.equal((await post(body)).id, sent.id);
  assert.equal(logged().length, 1);
  assert.equal(JSON.parse(bucket.objects.get(stateKey(ID))).notes.length, 1);
  assert.equal((await read()).body.notes[0].id, sent.id);
});

test('a lost or stale head object does not disturb the numbering', async () => {
  const { bucket, send, logged } = setup();
  await send({});
  await send({});
  bucket.objects.delete(HEAD_KEY);
  await send({});
  bucket.set(HEAD_KEY, '1');
  await send({});
  bucket.fail = (action, key) => (action === 'put' && key === HEAD_KEY ? new Error('too fast') : null);
  assert.equal((await send({})).status, 200);
  assert.deepEqual(logged(), [1, 2, 3, 4, 5].map(logKey));
});

test('a page takes 60 notes an hour', async () => {
  const { send, post, addPage, clock } = setup();
  const body = { key: newKey(), item: 1, choice: 'good' };
  assert.equal((await post(body)).status, 200);
  for (let i = 1; i < 60; i += 1) {
    clock.now += 1000;
    assert.equal((await send({})).status, 200);
  }
  const refused = await send({});
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), String(3600 - 59));
  // A repeat is not a new note, and another page has its own hour.
  assert.equal((await post(body)).status, 200);
  addPage(pageId(1));
  assert.equal((await send({}, { id: pageId(1) })).status, 200);
  clock.now = NOW + HOUR - 1;
  assert.equal((await send({})).status, 429);
  clock.now = NOW + HOUR;
  assert.equal((await send({})).status, 200);
  assert.equal((await send({})).status, 429);
});

test('a page takes 200 notes in all', async () => {
  const { send, post, clock, logged } = setup();
  const body = { key: newKey(), item: 1, choice: 'good' };
  const first = await post(body);
  for (let i = 1; i < 200; i += 1) {
    clock.now += 61_000;
    assert.equal((await send({})).status, 200, String(i));
  }
  clock.now += HOUR;
  assert.equal((await send({})).status, 409);
  assert.equal((await post(body)).id, first.id);
  assert.equal(logged().length, 200);
});

test('only the page itself can send: another origin or none is refused', async () => {
  const { bucket, send, logged } = setup();
  for (const origin of ['https://other.test', 'http://example.test', 'https://example.test:8443', 'null', null]) {
    const before = bucket.log.length;
    assert.equal((await send({}, { origin })).status, 403, String(origin));
    assert.equal(bucket.log.length, before, 'refused before any look-up');
  }
  const answer = await send({});
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('access-control-allow-origin'), null);
  assert.equal(logged().length, 1);
});

test('a page without notes, an unknown page and an expired page take none', async () => {
  const { bucket, send, addPage, clock, logged } = setup();
  addPage(pageId(1), null);
  assert.equal((await send({}, { id: pageId(1) })).status, 404);
  assert.equal((await send({}, { id: pageId(2) })).status, 404);
  assert.equal((await send({}, { id: 'short' })).status, 404);
  addPage(pageId(3), { items: 'many', task: null });
  assert.equal((await send({}, { id: pageId(3) })).status, 404);
  clock.now = Date.parse(EXPIRES);
  assert.equal((await send({})).status, 410);
  assert.equal(logged().length, 0);
  assert.equal(bucket.objects.has(stateKey(ID)), false);
});

test('reading needs the read key', async () => {
  const { read, send } = setup();
  await send({ text: 'private' });
  for (const auth of [null, '', 'Bearer ', 'Bearer wrong', `Bearer ${READ_KEY}x`, `Bearer ${READ_KEY.slice(1)}`, READ_KEY, `Basic ${READ_KEY}`]) {
    const answer = await read('', { auth });
    assert.equal(answer.status, 401, String(auth));
    assert.doesNotMatch(answer.text, /private/);
  }
  assert.equal((await read()).status, 200);
  assert.equal((await read('', { method: 'HEAD' })).status, 404);
});

test('without the secret there is nothing at /notes', async () => {
  for (const NOTES_READ_KEY of [undefined, '']) {
    const { read } = setup({ env: { NOTES_READ_KEY } });
    for (const auth of [null, 'Bearer ', `Bearer ${READ_KEY}`]) assert.equal((await read('', { auth })).status, 404);
  }
});

test('a cursor that is not a number is refused', async () => {
  const { read } = setup();
  for (const after of ['abc', '-1', '1.5', '01', '99999999999999999']) {
    assert.equal((await read(`?after=${after}`)).status, 400, after);
  }
});

test('order and cursor over 1,200 notes', async () => {
  const { send, read, addPage, clock } = setup();
  const empty = (await read()).body;
  assert.deepEqual(empty, { notes: [], next: '0' });
  const sent = [];
  for (let page = 0; page < 6; page += 1) {
    if (page) addPage(pageId(page));
    for (let i = 0; i < 200; i += 1) {
      clock.now += 61_000;
      const answer = await send({ text: `n${sent.length}` }, { id: page ? pageId(page) : ID });
      assert.equal(answer.status, 200);
      sent.push(answer.id);
    }
  }
  const seen = [];
  let after = '0';
  const sizes = [];
  for (;;) {
    const { notes, next } = (await read(`?after=${after}`)).body;
    if (!notes.length) {
      assert.equal(next, after, 'an empty answer gives the same cursor back');
      break;
    }
    sizes.push(notes.length);
    seen.push(...notes.map((note) => note.id));
    assert.ok(Number(next) > Number(after));
    after = next;
  }
  assert.deepEqual(sizes, Array(12).fill(100));
  assert.deepEqual(seen, sent);
  assert.equal(new Set(seen).size, 1200);
  assert.deepEqual((await read('?after=1199')).body.notes.map((note) => note.id), sent.slice(1199));
  // Strictly after: a later note is the only one after the last cursor.
  clock.now += HOUR;
  addPage(pageId(6));
  const late = await send({}, { id: pageId(6) });
  assert.deepEqual((await read(`?after=${after}`)).body.notes.map((note) => note.id), [late.id]);
});

test('empty markers are stepped over, also when they fill a whole listing', async () => {
  const { bucket, send, read } = setup();
  for (let seq = 1; seq <= 150; seq += 1) bucket.set(logKey(seq), '{"removed":true}');
  assert.deepEqual((await read()).body, { notes: [], next: '0' });
  const sent = await send({});
  const { notes, next } = (await read()).body;
  assert.deepEqual([notes.map((note) => note.id), next], [[sent.id], '151']);
});

test('text with HTML is stored and handed out as the same text', async () => {
  const { bucket, send, read, logged } = setup();
  const text = '<script>alert(1)</script> & "quotes" <img src=x onerror=alert(2)>';
  await send({ text });
  assert.equal(JSON.parse(bucket.objects.get(logged()[0])).text, text);
  const answer = await read();
  assert.equal(answer.body.notes[0].text, text);
  assert.equal(answer.headers.get('content-type'), 'application/json');
  assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
});

test('the log and the page record are not reachable as files', async () => {
  const { bucket, send } = setup();
  await send({ text: 'private' });
  for (const path of [`/p/${ID}/notes`, `/p/${ID}/notes-state.json`, '/notes/log/0000000000000001', '/notes/head']) {
    const response = await handle(new Request(`${ORIGIN}${path}`), { BUCKET: bucket.binding }, () => NOW);
    assert.equal(response.status, 404, path);
  }
});
