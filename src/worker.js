// Serves uploaded folders at /p/<id>/ until their date, and takes and hands out
// review notes. Everything else is GET and HEAD only.
import { NoteRefusal, notesAfter, takeNote } from './notes.js';
import { renderPlayPage, renderStepPage } from './play-page.js';
import {
  PLAY_CONFIG_FILE,
  PlayConfigError,
  checkPlayConfig,
  fileKey,
  isCursor,
  isExpired,
  isId,
  metaKey,
  notesSettings,
  parseMeta,
  parsePlayConfig,
} from './shared.js';

const MAX_CACHE_SECONDS = 3600;

const BASE_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function plain(request, status, text, extra = {}) {
  const headers = {
    ...BASE_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extra,
  };
  return new Response(request.method === 'HEAD' ? null : text, { status, headers });
}

// Every refusal is this one answer, so it says nothing about what exists.
const notFound = (request) => plain(request, 404, 'Not found.\n');

/** The path inside the folder, or null when it cannot name a listed file. */
function filePath(rest) {
  if (rest === '/') return 'index.html';
  const segments = [];
  for (const raw of rest.slice(1).split('/')) {
    let segment;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment.includes('/')) return null;
    segments.push(segment);
  }
  return segments.join('/');
}

function cacheControl(meta, now) {
  const left = Math.floor((Date.parse(meta.expires) - now) / 1000);
  const age = Math.min(MAX_CACHE_SECONDS, left);
  return age > 0 ? `private, max-age=${age}, must-revalidate` : 'no-store';
}

const matchesTag = (header, etag) =>
  header.split(',').some((tag) => {
    const value = tag.trim().replace(/^W\//, '');
    return value === '*' || value === etag;
  });

/**
 * One byte range of a file of `size` bytes.
 * null: send the whole file. 'unsatisfiable': 416. Otherwise {start, end}.
 */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(match[1]);
  const last = match[2] === '' ? Infinity : Number(match[2]);
  if (last < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { start, end: Math.min(last, size - 1) };
}

const json = (request, body) =>
  plain(request, 200, JSON.stringify(body), { 'Content-Type': 'application/json' });

const html = (request, body) => plain(request, 200, body, { 'Content-Type': 'text/html; charset=utf-8' });

async function readPlayConfig(env, id, meta) {
  const fallback = checkPlayConfig({});
  const entry = meta.files.find((file) => file.path === PLAY_CONFIG_FILE);
  if (!entry) return { config: fallback, configError: null };
  const stored = await env.BUCKET.get(fileKey(id, entry.path));
  if (!stored) return { config: fallback, configError: `${PLAY_CONFIG_FILE} cannot be read` };
  try {
    return { config: parsePlayConfig(await stored.text()), configError: null };
  } catch (error) {
    if (!(error instanceof PlayConfigError)) throw error;
    return { config: fallback, configError: `${PLAY_CONFIG_FILE}: ${error.message}` };
  }
}

async function readMeta(env, id) {
  const stored = await env.BUCKET.get(metaKey(id));
  return stored ? parseMeta(await stored.text()) : null;
}

const refuse = (request, error) => {
  if (!(error instanceof NoteRefusal)) throw error;
  return plain(request, error.status, `${error.message}\n`, error.headers);
};

/** POST /p/<id>/notes, only from the page itself. */
async function postNote(request, env, url, clock) {
  const route = /^\/p\/([^/]+)\/notes$/.exec(url.pathname);
  if (!route || !isId(route[1])) return notFound(request);
  // Before any look-up, so another site learns nothing about which pages exist.
  if (request.headers.get('Origin') !== url.origin) return plain(request, 403, 'Forbidden.\n');
  const meta = await readMeta(env, route[1]);
  if (!notesSettings(meta)) return notFound(request);
  try {
    return json(request, { id: await takeNote(request, env.BUCKET, route[1], meta, clock) });
  } catch (error) {
    return refuse(request, error);
  }
}

// Both sides are hashed first, so the comparison takes the same time for any guess.
async function sameKey(given, expected) {
  const [a, b] = await Promise.all(
    [given, expected].map(async (value) => {
      const bytes = new TextEncoder().encode(value);
      return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    }),
  );
  return a.reduce((difference, byte, index) => difference | (byte ^ b[index]), 0) === 0;
}

/** GET /notes?after=<cursor>, for the holder of the read key. */
async function readNotes(request, env, url) {
  // Without a key of its own set, this address does not exist.
  if (!env.NOTES_READ_KEY) return notFound(request);
  const given = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!(await sameKey(given ?? '', env.NOTES_READ_KEY))) return plain(request, 401, 'Unauthorized.\n');
  const after = url.searchParams.get('after') || '0';
  if (!isCursor(after)) return plain(request, 400, 'Bad cursor.\n');
  try {
    return json(request, await notesAfter(env.BUCKET, after));
  } catch (error) {
    return refuse(request, error);
  }
}

export async function handle(request, env, clock = Date.now) {
  const url = new URL(request.url);
  if (request.method === 'POST') return postNote(request, env, url, clock);
  if (request.method !== 'GET' && request.method !== 'HEAD') return notFound(request);
  if (url.pathname === '/notes' && request.method === 'GET') return readNotes(request, env, url);
  if (url.pathname === '/robots.txt') {
    return plain(request, 200, 'User-agent: *\nDisallow: /\n', {
      'Cache-Control': `public, max-age=${MAX_CACHE_SECONDS}`,
    });
  }

  const route = /^\/p\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!route || !isId(route[1])) return notFound(request);
  const [, id, rest] = route;

  const meta = await readMeta(env, id);
  if (!meta) return notFound(request);
  // Read the clock after the storage round trip, not before it.
  const now = clock();
  if (isExpired(meta, now)) return plain(request, 410, 'This link has expired.\n');

  if (rest === undefined) {
    return new Response(null, {
      status: 302,
      headers: { ...BASE_HEADERS, 'Cache-Control': 'no-store', Location: `/p/${id}/${url.search}` },
    });
  }

  if (rest === '/~play/' || rest === '/~step/') {
    const play = await readPlayConfig(env, id, meta);
    if (rest === '/~play/') {
      return html(request, renderPlayPage({ meta, config: play.config, configError: play.configError }));
    }
    const index = meta.files.find((entry) => entry.path === 'index.html');
    if (!index) return notFound(request);
    const stored = await env.BUCKET.get(fileKey(id, index.path));
    if (!stored) return notFound(request);
    return html(request, renderStepPage(await stored.text(), { id, config: play.config }));
  }

  const fileRest = rest.startsWith('/~step/') ? rest.slice('/~step'.length) : rest;
  const path = filePath(fileRest);
  const file = meta.files.find((entry) => entry.path === path);
  if (!file) return notFound(request);

  const etag = `"${file.sha256}"`;
  const headers = new Headers({
    ...BASE_HEADERS,
    'Content-Type': file.type,
    'Cache-Control': cacheControl(meta, now),
    'Accept-Ranges': 'bytes',
    ETag: etag,
  });
  if (file.encoding) {
    headers.set('Content-Encoding', file.encoding);
    // Asks Cloudflare's edge not to unpack or re-pack these on the way out.
    headers.set('Cache-Control', `${headers.get('Cache-Control')}, no-transform`);
  }
  // "manual" keeps the runtime from compressing bytes that are already compressed.
  const encodeBody = file.encoding ? 'manual' : 'automatic';

  const ifNoneMatch = request.headers.get('If-None-Match');
  if (ifNoneMatch && matchesTag(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }

  const key = fileKey(id, file.path);
  if (request.method === 'HEAD') {
    if (!(await env.BUCKET.head(key))) return notFound(request);
    headers.set('Content-Length', String(file.size));
    return new Response(null, { status: 200, headers, encodeBody });
  }

  const ifRange = request.headers.get('If-Range');
  const range = !ifRange || ifRange === etag ? parseRange(request.headers.get('Range'), file.size) : null;
  if (range === 'unsatisfiable') {
    return plain(request, 416, 'Range not satisfiable.\n', { 'Content-Range': `bytes */${file.size}` });
  }

  const object = range
    ? await env.BUCKET.get(key, { range: { offset: range.start, length: range.end - range.start + 1 } })
    : await env.BUCKET.get(key);
  if (!object) return notFound(request);

  if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${file.size}`);
  headers.set('Content-Length', String(range ? range.end - range.start + 1 : file.size));
  return new Response(object.body, { status: range ? 206 : 200, headers, encodeBody });
}

export default {
  fetch: (request, env) => handle(request, env),
};
