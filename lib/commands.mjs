// The commands. Storage, clock and output are passed in so tests can fake them.
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  ID_ALPHABET,
  ID_LENGTH,
  LOG_PREFIX,
  fileKey,
  isCursor,
  isExpired,
  isId,
  metaKey,
  notesSettings,
  parseMeta,
  parseNote,
  prefixOf,
  seqOf,
} from '../src/shared.js';
import { LIMITS, Refusal, formatBytes, scanFolder } from './folder.mjs';
import { restStore } from './r2.mjs';
import { MARKER, buildReview } from './review.mjs';

const DAY_MS = 86_400_000;
const PARALLEL = 4;
const TRIES = 3;
const DEFAULT_DAYS = 14;
// rm and prune never take a note younger than this.
const NOTE_KEEP_MS = 30 * DAY_MS;
const EMPTY_NOTE = '{"removed":true}';

export const USAGE = `usage:
  node bin/playroom.mjs put DIR --title T [--days ${DEFAULT_DAYS}] [--dry-run]
  node bin/playroom.mjs list
  node bin/playroom.mjs extend ID --days N
  node bin/playroom.mjs rm ID
  node bin/playroom.mjs prune [--dry-run]
  node bin/playroom.mjs size
  node bin/playroom.mjs review SPEC.json -o DIR
  node bin/playroom.mjs notes [ID] [--after CURSOR] [--json]`;

class UsageError extends Error {}

export function newId() {
  // 256 is a multiple of 32, so the low five bits of a random byte are uniform.
  return Array.from(randomBytes(ID_LENGTH), (byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join('');
}

const clean = (text) => String(text).replace(/\p{Cc}/gu, ' ');

function retrying(store, sleep) {
  async function attempt(action) {
    for (let tries = 1; ; tries += 1) {
      try {
        return await action();
      } catch (error) {
        if (tries === TRIES) throw error;
        await sleep(error.retryAfter ? Math.min(error.retryAfter, 300) * 1000 : 500 * 3 ** (tries - 1));
      }
    }
  }
  return {
    list: (prefix) => attempt(() => store.list(prefix)),
    get: (key) => attempt(() => store.get(key)),
    put: (key, body, type) => attempt(() => store.put(key, body, type)),
    delete: (key) => attempt(() => store.delete(key)),
  };
}

/** Runs `action` on every item, four at a time. Settles only when none is still running. */
async function inParallel(items, action) {
  let next = 0;
  let failure;
  async function lane() {
    while (!failure && next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await action(item);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, lane));
  if (failure) throw failure;
}

const sum = (objects) => objects.reduce((total, object) => total + object.size, 0);

/** Groups a bucket listing by folder id and reads each folder's meta.json. */
async function readFolders(store, objects) {
  const byId = new Map();
  for (const object of objects) {
    const id = /^p\/([^/]+)\//.exec(object.key)?.[1];
    if (!id || !isId(id)) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(object);
  }
  const folders = [];
  await inParallel([...byId], async ([id, keys]) => {
    const text = keys.some((object) => object.key === metaKey(id)) ? await store.get(metaKey(id)) : null;
    folders.push({ id, objects: keys, bytes: sum(keys), meta: text === null ? null : parseMeta(text) });
  });
  // Unfinished folders first, then the one that ends soonest.
  const end = (folder) => (folder.meta ? Date.parse(folder.meta.expires) : -Infinity);
  return folders.sort((a, b) => end(a) - end(b) || a.id.localeCompare(b.id));
}

const stateOf = (folder, now) => (!folder.meta ? 'incomplete' : isExpired(folder.meta, now) ? 'expired' : 'live');

const summary = (folder, now) =>
  [
    folder.id,
    stateOf(folder, now).padEnd(10),
    folder.meta?.expires ?? '-'.padEnd(24),
    formatBytes(folder.bytes).padStart(9),
    clean(folder.meta?.title ?? ''),
  ]
    .join('  ')
    .trimEnd();

/** Removes meta.json and the files; `metaFirst` decides which side goes first. */
async function removeFolder(store, id, objects, { metaFirst }) {
  const meta = objects.filter((object) => object.key === metaKey(id));
  const files = objects.filter((object) => object.key !== metaKey(id));
  for (const group of metaFirst ? [meta, files] : [files, meta]) {
    await inParallel(group, (object) => store.delete(object.key));
  }
}

/**
 * Removes the notes older than 30 days of pages that are gone. The newest entry
 * keeps its name, emptied: it marks how far the numbering has come.
 */
async function dropOldNotes(store, now, isGone, { dryRun = false } = {}) {
  const keys = (await store.list(LOG_PREFIX)).map((object) => object.key).sort();
  let removed = 0;
  for (const [index, key] of keys.entries()) {
    const text = await store.get(key);
    if (text === null) continue;
    const note = parseNote(text);
    // Numbered in the order received, so everything after this is younger too.
    if (note && !(now - Date.parse(note.at) >= NOTE_KEEP_MS)) break;
    if (note && !isGone(note.page)) continue;
    const newest = index === keys.length - 1;
    if (!note && newest) continue;
    if (note) removed += 1;
    if (dryRun) continue;
    if (newest) await store.put(key, EMPTY_NOTE, 'application/json');
    else await store.delete(key);
  }
  return removed;
}

/** Takes the review marker out of a scanned folder; its content goes into meta.json. */
async function takeMarker(scan) {
  const marker = scan.files.find((file) => file.path === MARKER);
  if (!marker) return { ...scan, notes: null };
  const text = await readFile(marker.abs, 'utf8');
  let notes;
  try {
    notes = notesSettings(JSON.parse(text));
  } catch {
    notes = null;
  }
  if (!notes) throw new Refusal(`${MARKER} is not what review writes; build the folder again`);
  return {
    files: scan.files.filter((file) => file !== marker),
    total: scan.total - marker.size,
    notes: { items: notes.items, task: notes.task },
  };
}

// A note is written by whoever has the address: nothing in it may steer a terminal.
const UNSAFE = /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const safeJson = (value) =>
  JSON.stringify(value).replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const noteLine = ({ at, page, task, item, choice, where, text }) =>
  [
    at,
    page,
    task === null ? '-' : `task ${task}`,
    `item ${item}`,
    choice ?? '-',
    where === null ? '-' : 't' in where ? `${where.t}s` : `${where.x},${where.y}`,
    text ?? '',
  ]
    .map((part) => clean(part).replace(UNSAFE, ' '))
    .join('  ')
    .trimEnd();

function parseDays(value) {
  const days = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(days >= LIMITS.minDays && days <= LIMITS.maxDays)) {
    throw new Refusal(`--days must be a whole number from ${LIMITS.minDays} to ${LIMITS.maxDays}`);
  }
  return days;
}

function requireId(id) {
  if (!isId(id ?? '')) throw new Refusal('that is not a folder id (see: list)');
  return id;
}

function secretsIn(env) {
  return ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']
    .flatMap((name) => [env[name], env[name]?.trim()])
    .filter((value) => value && value.length >= 4);
}

function connect(context) {
  const { env, createStore, sleep } = context;
  const read = (name) => {
    const value = env[name]?.trim();
    if (!value) throw new Refusal(`set ${name} in the environment`);
    // Checked here so that no later error can quote a malformed value.
    if (!/^[\x21-\x7e]+$/.test(value)) throw new Refusal(`${name} holds characters that cannot be used`);
    return value;
  };
  const config = {
    token: read('CLOUDFLARE_API_TOKEN'),
    accountId: read('CLOUDFLARE_ACCOUNT_ID'),
    bucket: env.PLAYROOM_BUCKET?.trim() || 'playroom',
  };
  return retrying(createStore(config), sleep);
}

function requireOrigin(env) {
  let url;
  try {
    url = new URL(env.PLAYROOM_ORIGIN?.trim());
  } catch {
    url = null;
  }
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') {
    throw new Refusal('set PLAYROOM_ORIGIN to the address of the worker (https://…)');
  }
  return url.origin;
}

/** Throws with advice on what to remove when `incoming` bytes would not fit. */
async function checkRoom(store, incoming, now) {
  const objects = await store.list('');
  const over = sum(objects) + incoming - LIMITS.bucketBytes;
  if (over <= 0) return;

  const folders = await readFolders(store, objects);
  const expiredFirst = [...folders].sort(
    (a, b) => Number(stateOf(a, now) === 'live') - Number(stateOf(b, now) === 'live'),
  );
  const remove = [];
  let freed = 0;
  for (const folder of expiredFirst) {
    if (freed >= over) break;
    remove.push(folder);
    freed += folder.bytes;
  }
  const lines = [
    `the bucket would hold more than ${formatBytes(LIMITS.bucketBytes)}: ${formatBytes(over)} too much.`,
    'Remove these first (node bin/playroom.mjs rm ID; expired ones also go with prune):',
    ...remove.map((folder) => `  ${summary(folder, now)}`),
  ];
  if (freed < over) lines.push('  and objects outside playroom folders, which this command does not touch');
  throw new Refusal(lines.join('\n'));
}

const COMMANDS = {
  async put(context, [dir, ...extra], options) {
    const { out, now } = context;
    if (!dir || extra.length) throw new UsageError('put needs one folder');
    const title = options.title?.trim();
    if (!title) throw new Refusal('put needs --title');
    const days = parseDays(options.days ?? String(DEFAULT_DAYS));
    const { files, total, notes } = await takeMarker(await scanFolder(dir));

    if (options['dry-run']) {
      for (const file of files) {
        out(`${clean(file.path)}  ${formatBytes(file.size)}  ${file.type}${file.encoding ? `  ${file.encoding}` : ''}`);
      }
      if (notes) out(`takes notes on ${notes.items} item(s)`);
      out(`dry run: ${files.length} files, ${formatBytes(total)}, ${days} days. Nothing was uploaded.`);
      return;
    }

    const origin = requireOrigin(context.env);
    const store = connect(context);
    const id = newId();
    const created = Math.floor(now() / 1000) * 1000;
    const meta = {
      title,
      created: new Date(created).toISOString(),
      expires: new Date(created + days * DAY_MS).toISOString(),
      files: files.map(({ path, size, type, encoding }) => ({ path, size, sha256: '0'.repeat(64), type, encoding })),
      ...(notes ? { notes } : {}),
    };
    // The placeholder hashes give meta.json its final size.
    await checkRoom(store, total + Buffer.byteLength(JSON.stringify(meta)), now());

    const sent = [];
    try {
      await inParallel([...files.entries()], async ([index, file]) => {
        const body = await readFile(file.abs);
        if (body.length !== file.size) throw new Refusal(`file changed while uploading: ${clean(file.path)}`);
        meta.files[index].sha256 = createHash('sha256').update(body).digest('hex');
        const key = fileKey(id, file.path);
        sent.push({ key });
        await store.put(key, body, file.type);
      });
      // Last: a folder without meta.json does not exist for the worker.
      sent.push({ key: metaKey(id) });
      await store.put(metaKey(id), JSON.stringify(meta), 'application/json');
    } catch (error) {
      // Try every delete even when one fails. meta.json goes first in case its
      // upload arrived but the answer was lost.
      let leftOver = false;
      const drop = (object) =>
        store.delete(object.key).catch(() => {
          leftOver = true;
        });
      await inParallel(sent.filter((object) => object.key === metaKey(id)), drop);
      await inParallel(sent.filter((object) => object.key !== metaKey(id)), drop);
      if (leftOver) {
        context.err(`could not remove everything that was uploaded; run: node bin/playroom.mjs rm ${id}`);
      }
      throw error;
    }

    out(`uploaded ${files.length} files, ${formatBytes(total)}`);
    out(`id ${id}`);
    out(`expires ${meta.expires}`);
    out(`${origin}/p/${id}/`);
  },

  async list(context, args) {
    if (args.length) throw new UsageError('list takes no argument');
    const store = connect(context);
    const folders = await readFolders(store, await store.list('p/'));
    if (!folders.length) context.out('no folders');
    for (const folder of folders) context.out(summary(folder, context.now()));
  },

  async extend(context, [id, ...extra], options) {
    if (extra.length || options.days === undefined) throw new UsageError('extend needs ID and --days N');
    requireId(id);
    const days = parseDays(options.days);
    const store = connect(context);
    const objects = await store.list(prefixOf(id));
    const [folder] = await readFolders(store, objects);
    if (!folder?.meta) throw new Refusal('no finished folder with that id');
    const sizes = new Map(objects.map((object) => [object.key, object.size]));
    if (!folder.meta.files.every((file) => sizes.get(fileKey(id, file.path)) === file.size)) {
      throw new Refusal('files of this folder are missing; remove it and upload it again');
    }

    const now = context.now();
    const from = Math.max(Date.parse(folder.meta.expires), Math.floor(now / 1000) * 1000);
    const expires = from + days * DAY_MS;
    if (expires > now + LIMITS.maxDays * DAY_MS) {
      throw new Refusal(`a folder can end at most ${LIMITS.maxDays} days from now; use a smaller --days`);
    }
    const meta = { ...folder.meta, expires: new Date(expires).toISOString() };
    await store.put(metaKey(id), JSON.stringify(meta), 'application/json');
    context.out(`${id} now expires ${meta.expires}`);
  },

  async rm(context, [id, ...extra]) {
    if (!id || extra.length) throw new UsageError('rm needs one ID');
    requireId(id);
    const store = connect(context);
    const objects = await store.list(prefixOf(id));
    if (!objects.length) throw new Refusal('no folder with that id');
    // meta.json first: the worker stops serving before the files go.
    await removeFolder(store, id, objects, { metaFirst: true });
    context.out(`removed ${id} (${formatBytes(sum(objects))})`);
    const notes = await dropOldNotes(store, context.now(), (page) => page === id);
    if (notes) context.out(`removed ${notes} note(s) older than 30 days`);
  },

  async prune(context, args, options) {
    if (args.length) throw new UsageError('prune takes no argument');
    const store = connect(context);
    const folders = await readFolders(store, await store.list('p/'));
    const expired = folders.filter((folder) => stateOf(folder, context.now()) === 'expired');
    for (const folder of expired) {
      // meta.json last: an interrupted prune finds the folder again next time.
      if (!options['dry-run']) await removeFolder(store, folder.id, folder.objects, { metaFirst: false });
      context.out(`${options['dry-run'] ? 'would remove' : 'removed'}  ${summary(folder, context.now())}`);
    }
    if (!expired.length) context.out('nothing has expired');
    const unfinished = folders.filter((folder) => !folder.meta).length;
    if (unfinished) context.out(`${unfinished} incomplete folder(s) left alone (see: list)`);
    const kept = new Set(folders.filter((folder) => !expired.includes(folder)).map((folder) => folder.id));
    const dryRun = Boolean(options['dry-run']);
    const notes = await dropOldNotes(store, context.now(), (page) => !kept.has(page), { dryRun });
    if (notes) context.out(`${dryRun ? 'would remove' : 'removed'} ${notes} note(s) older than 30 days`);
  },

  async size(context, args) {
    if (args.length) throw new UsageError('size takes no argument');
    const store = connect(context);
    const objects = await store.list('');
    const folders = new Set(objects.map((object) => /^p\/([^/]+)\//.exec(object.key)?.[1]).filter(Boolean));
    context.out(`${formatBytes(sum(objects))} of ${formatBytes(LIMITS.bucketBytes)} used, ${folders.size} folder(s)`);
  },

  async review(context, [spec, ...extra], options) {
    if (!spec || extra.length || !options.out) throw new UsageError('review needs SPEC.json and -o DIR');
    const { items, total } = await buildReview(spec, options.out);
    context.out(`wrote ${options.out}: ${items} item(s), ${formatBytes(total)} of pictures and film`);
    context.out(`upload it with: node bin/playroom.mjs put ${options.out} --title T`);
  },

  async notes(context, [id, ...extra], options) {
    if (extra.length) throw new UsageError('notes takes at most one ID');
    if (id !== undefined) requireId(id);
    const after = options.after ?? '0';
    if (!isCursor(after)) throw new Refusal('--after takes the number printed as "next"');
    const store = connect(context);
    const keys = (await store.list(LOG_PREFIX))
      .map((object) => object.key)
      .filter((key) => seqOf(key) > Number(after))
      .sort();
    const read = new Array(keys.length);
    await inParallel([...keys.entries()], async ([index, key]) => {
      const text = await store.get(key);
      // A listed object that cannot be read must not be stepped over.
      if (text === null) throw new Refusal('a note disappeared while reading; run the command again');
      read[index] = { key, note: parseNote(text) };
    });
    const stored = read.filter((entry) => entry.note);
    const next = stored.length ? String(seqOf(stored.at(-1).key)) : after;
    const notes = stored
      .map(({ note }) => {
        const { id: noteId, task, page, item, where, text, choice, at } = note;
        return { id: noteId, task, page, item, where, text, choice, at };
      })
      .filter((note) => id === undefined || note.page === id);

    if (options.json) {
      context.out(safeJson({ notes, next }));
      return;
    }
    for (const note of notes) context.out(noteLine(note));
    if (!notes.length) context.out('no notes');
    context.out(`next ${next}`);
  },
};

const OPTIONS = {
  put: { title: { type: 'string' }, days: { type: 'string' }, 'dry-run': { type: 'boolean' } },
  list: {},
  extend: { days: { type: 'string' } },
  rm: {},
  prune: { 'dry-run': { type: 'boolean' } },
  size: {},
  review: { out: { type: 'string', short: 'o' } },
  notes: { after: { type: 'string' }, json: { type: 'boolean' } },
};

/** Runs one command line and returns the exit code. */
export async function run(argv, { env, out, err, createStore = restStore, now = Date.now, sleep = defaultSleep }) {
  const secrets = secretsIn(env);
  const redact = (line) => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(line));
  const context = {
    env,
    createStore,
    now,
    sleep,
    out: (line) => out(redact(line)),
    err: (line) => err(redact(line)),
  };

  const [name, ...rest] = argv;
  try {
    if (!Object.hasOwn(COMMANDS, name ?? '')) throw new UsageError(name ? `unknown command: ${name}` : 'no command');
    let parsed;
    try {
      parsed = parseArgs({ args: rest, options: OPTIONS[name], allowPositionals: true });
    } catch (error) {
      throw new UsageError(error.message);
    }
    await COMMANDS[name](context, parsed.positionals, parsed.values);
    return 0;
  } catch (error) {
    // The message only: a stack trace or cause could quote a request.
    context.err(`playroom: ${error.message}`);
    if (error instanceof UsageError) context.err(USAGE);
    return error instanceof UsageError ? 2 : 1;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
