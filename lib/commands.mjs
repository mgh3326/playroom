// The six commands. Storage, clock and output are passed in so tests can fake them.
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ID_ALPHABET, ID_LENGTH, fileKey, isExpired, isId, metaKey, parseMeta, prefixOf } from '../src/shared.js';
import { LIMITS, Refusal, formatBytes, scanFolder } from './folder.mjs';
import { restStore } from './r2.mjs';

const DAY_MS = 86_400_000;
const PARALLEL = 4;
const TRIES = 3;
const DEFAULT_DAYS = 14;

export const USAGE = `usage:
  node bin/playroom.mjs put DIR --title T [--days ${DEFAULT_DAYS}] [--dry-run]
  node bin/playroom.mjs list
  node bin/playroom.mjs extend ID --days N
  node bin/playroom.mjs rm ID
  node bin/playroom.mjs prune [--dry-run]
  node bin/playroom.mjs size`;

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
    const { files, total } = await scanFolder(dir);

    if (options['dry-run']) {
      for (const file of files) {
        out(`${clean(file.path)}  ${formatBytes(file.size)}  ${file.type}${file.encoding ? `  ${file.encoding}` : ''}`);
      }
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
  },

  async size(context, args) {
    if (args.length) throw new UsageError('size takes no argument');
    const store = connect(context);
    const objects = await store.list('');
    const folders = new Set(objects.map((object) => /^p\/([^/]+)\//.exec(object.key)?.[1]).filter(Boolean));
    context.out(`${formatBytes(sum(objects))} of ${formatBytes(LIMITS.bucketBytes)} used, ${folders.size} folder(s)`);
  },
};

const OPTIONS = {
  put: { title: { type: 'string' }, days: { type: 'string' }, 'dry-run': { type: 'boolean' } },
  list: {},
  extend: { days: { type: 'string' } },
  rm: {},
  prune: { 'dry-run': { type: 'boolean' } },
  size: {},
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
