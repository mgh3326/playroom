// Review notes: a page sends them, one reader with a key fetches them.
//
// The log is a run of numbered objects with no gap: a writer creates number
// n + 1 only after it has seen n, and only if n + 1 does not exist yet. So a
// reader that has read up to a number never misses an earlier one.
import {
  CHOICES,
  HEAD_KEY,
  ID_ALPHABET,
  ID_LENGTH,
  LOG_PREFIX,
  NOTE_LIMITS,
  isCursor,
  isExpired,
  letters,
  logKey,
  notesSettings,
  parseNote,
  seqOf,
  stateKey,
} from './shared.js';

const HOUR_MS = 3_600_000;
const TRIES = 8;
const FIELDS = ['key', 'item', 'where', 'text', 'choice'];
const KEY_PATTERN = /^[A-Za-z0-9_-]{26}$/;
const DAY_SECONDS = 86_400;

/** Thrown when the answer to a note is something other than "stored". */
export class NoteRefusal extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const within = (value, max) => typeof value === 'number' && value >= 0 && value <= max;

function isWhere(where) {
  if (!isObject(where)) return false;
  const names = Object.keys(where).sort().join();
  if (names === 'x,y') return within(where.x, 1) && within(where.y, 1);
  return names === 't' && within(where.t, DAY_SECONDS);
}

/** The note as sent, or a NoteRefusal naming the first field that is wrong. */
export function checkNote(value, items) {
  const bad = (what) => new NoteRefusal(400, `Bad note: ${what}.`);
  if (!isObject(value)) throw bad('not an object');
  if (Object.keys(value).some((name) => !FIELDS.includes(name))) throw bad('unknown field');
  const { key, item, where, text, choice } = value;
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) throw bad('key');
  if (!Number.isInteger(item) || item < 1 || item > items) throw bad('item');
  if (where !== undefined && !isWhere(where)) throw bad('where');
  if (text !== undefined && (typeof text !== 'string' || letters(text) > NOTE_LIMITS.textLetters)) throw bad('text');
  if (choice !== undefined && !CHOICES.includes(choice)) throw bad('choice');
  if (choice === undefined && !text?.trim()) throw bad('neither text nor choice');
  return { key, item, where: where ?? null, text: text ?? null, choice: choice ?? null };
}

/** The request body, or null when it is longer than `max` bytes. */
async function readAtMost(request, max) {
  const chunks = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks).text();
}

const pause = (tries) => new Promise((resolve) => setTimeout(resolve, tries * 40 + Math.random() * 60));

const onlyNew = () => new Headers({ 'If-None-Match': '*' });

/** Every log object numbered above `seq`, oldest first. */
async function* logAbove(bucket, seq) {
  let cursor;
  do {
    const page = await bucket.list({
      prefix: LOG_PREFIX,
      include: ['customMetadata'],
      ...(cursor ? { cursor } : { startAfter: logKey(seq) }),
    });
    yield* page.objects;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/** The highest number in the log. The head object only says where to start. */
async function lastSeq(bucket) {
  const head = await bucket.get(HEAD_KEY);
  const text = head ? await head.text() : '0';
  let last = isCursor(text) ? Number(text) : 0;
  for await (const object of logAbove(bucket, last)) last = seqOf(object.key);
  return last;
}

/** Runs `attempt` until it returns something; R2 refuses fast writes to one name. */
async function settle(attempt) {
  for (let tries = 1; tries <= TRIES; tries += 1) {
    try {
      const result = await attempt();
      if (result !== null) return result;
    } catch (error) {
      if (error instanceof NoteRefusal) throw error;
    }
    await pause(tries);
  }
  throw new NoteRefusal(503, 'Busy. Try again.', { 'Retry-After': '2' });
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(ID_LENGTH));
  return Array.from(bytes, (byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join('');
}

/**
 * Books a place for this key in the page's own record, which is what both
 * limits are counted on. A key seen before gets the booking it already has.
 */
function book(bucket, page, key, clock) {
  return settle(async () => {
    const stored = await bucket.get(stateKey(page));
    const state = stored ? JSON.parse(await stored.text()) : { notes: [] };
    const known = state.notes.find((entry) => entry.key === key);
    if (known) return known;

    if (state.notes.length >= NOTE_LIMITS.perPage) throw new NoteRefusal(409, 'This page has all the notes it takes.');
    const now = clock();
    const recent = state.notes.map((entry) => Date.parse(entry.at)).filter((at) => at > now - HOUR_MS);
    if (recent.length >= NOTE_LIMITS.perHour) {
      const wait = Math.max(1, Math.ceil((Math.min(...recent) + HOUR_MS - now) / 1000));
      throw new NoteRefusal(429, 'Too many notes this hour.', { 'Retry-After': String(wait) });
    }

    // `floor`: the note will be numbered above this, which bounds later searches.
    const entry = { key, id: newId(), at: new Date(now).toISOString(), floor: await lastSeq(bucket) };
    state.notes.push(entry);
    const saved = await bucket.put(stateKey(page), JSON.stringify(state), {
      onlyIf: stored ? { etagMatches: stored.etag } : onlyNew(),
    });
    return saved ? entry : null;
  });
}

/** Writes the note into the log unless it is there already. */
function append(bucket, note, floor) {
  return settle(async () => {
    let last = floor;
    for await (const object of logAbove(bucket, floor)) {
      if (object.customMetadata?.id === note.id) return true;
      last = seqOf(object.key);
    }
    const saved = await bucket.put(logKey(last + 1), JSON.stringify(note), {
      onlyIf: onlyNew(),
      customMetadata: { id: note.id },
    });
    if (!saved) return null;
    // Only a shortcut for the next writer; losing it costs a longer listing.
    await bucket.put(HEAD_KEY, String(last + 1)).catch(() => {});
    return true;
  });
}

/** Stores one note for the page whose meta.json is given. Returns its id. */
export async function takeNote(request, bucket, page, meta, clock) {
  const settings = notesSettings(meta);
  if (isExpired(meta, clock())) throw new NoteRefusal(410, 'This link has expired.');
  const type = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new NoteRefusal(415, 'Send JSON.');
  const body = await readAtMost(request, NOTE_LIMITS.bodyBytes);
  if (body === null) throw new NoteRefusal(413, 'Note too large.');
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    throw new NoteRefusal(400, 'Bad note: not JSON.');
  }
  const sent = checkNote(value, settings.items);

  const { id, at, floor } = await book(bucket, page, sent.key, clock);
  const { item, where, text, choice } = sent;
  await append(bucket, { id, task: settings.task, page, item, where, text, choice, at }, floor);
  return id;
}

/** Up to one answer's worth of notes numbered above `after`. */
export async function notesAfter(bucket, after) {
  const notes = [];
  let next = after;
  let listCursor;
  do {
    const page = await bucket.list({
      prefix: LOG_PREFIX,
      limit: NOTE_LIMITS.perRead - notes.length,
      ...(listCursor ? { cursor: listCursor } : { startAfter: logKey(after) }),
    });
    const read = await Promise.all(
      page.objects.map(async ({ key }) => {
        const object = await bucket.get(key);
        // A listed object that cannot be read must not be stepped over.
        if (!object) throw new NoteRefusal(503, 'Busy. Try again.', { 'Retry-After': '2' });
        return { key, note: parseNote(await object.text()) };
      }),
    );
    for (const { key, note } of read) {
      if (!note) continue;
      const { id, task, page: from, item, where, text, choice, at } = note;
      notes.push({ id, task, page: from, item, where, text, choice, at });
      next = String(seqOf(key));
    }
    listCursor = page.truncated ? page.cursor : undefined;
  } while (listCursor && notes.length < NOTE_LIMITS.perRead);
  return { notes, next };
}
