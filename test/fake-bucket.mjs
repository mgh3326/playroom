// An in-memory stand-in for both sides of R2: the worker's binding and the
// command's store. Not a test file of its own.
import { createHash } from 'node:crypto';
import { fileKey, metaKey } from '../src/shared.js';

export class FakeBucket {
  objects = new Map();
  custom = new Map();
  log = [];
  /** Return an Error from here to make one storage call fail. */
  fail = () => null;

  #enter(action, key) {
    this.log.push(`${action} ${key}`);
    const error = this.fail(action, key, this.log);
    if (error) throw error;
  }

  set(key, body) {
    this.objects.set(key, Buffer.from(body));
  }

  // The command's side (lib/r2.mjs).
  get store() {
    return {
      list: async (prefix) => {
        this.#enter('list', prefix);
        return [...this.objects]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, body]) => ({ key, size: body.size ?? body.length }));
      },
      get: async (key) => {
        this.#enter('get', key);
        return this.objects.get(key)?.toString() ?? null;
      },
      put: async (key, body) => {
        this.#enter('put', key);
        this.set(key, body);
      },
      delete: async (key) => {
        this.#enter('delete', key);
        this.objects.delete(key);
      },
    };
  }

  // The worker's side (the R2 binding).
  get binding() {
    const etagOf = (body) => createHash('md5').update(body).digest('hex');
    const describe = (body) => ({ size: body.length, etag: etagOf(body) });
    return {
      // Conditions as R2 applies them: a refused put returns null.
      put: async (key, value, options = {}) => {
        this.#enter('put', key);
        const current = this.objects.get(key);
        const { onlyIf } = options;
        if (onlyIf instanceof Headers) {
          if (onlyIf.get('If-None-Match') !== '*') throw new Error('unexpected condition');
          if (current) return null;
        } else if (onlyIf) {
          if (!current || etagOf(current) !== onlyIf.etagMatches) return null;
        }
        this.set(key, value);
        this.custom.set(key, options.customMetadata);
        return describe(this.objects.get(key));
      },
      list: async ({ prefix = '', startAfter = '', cursor = '', limit = 1000, include = [] } = {}) => {
        this.#enter('list', prefix);
        const after = cursor > startAfter ? cursor : startAfter;
        const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix) && key > after).sort();
        const page = keys.slice(0, limit);
        return {
          objects: page.map((key) => ({
            key,
            ...describe(this.objects.get(key)),
            customMetadata: include.includes('customMetadata') ? this.custom.get(key) : undefined,
          })),
          truncated: keys.length > limit,
          cursor: keys.length > limit ? page.at(-1) : undefined,
        };
      },
      head: async (key) => {
        this.#enter('head', key);
        const body = this.objects.get(key);
        return body ? describe(body) : null;
      },
      get: async (key, options) => {
        this.#enter('read', key);
        const body = this.objects.get(key);
        if (!body) return null;
        const { offset = 0, length = body.length } = options?.range ?? {};
        const part = body.subarray(offset, offset + length);
        return { ...describe(body), body: new Blob([part]).stream(), text: async () => part.toString() };
      },
    };
  }

  /** Writes a finished folder the way `put` leaves it. */
  addFolder(id, files, { title = 'A folder', expires = '2030-01-01T00:00:00.000Z' } = {}) {
    const list = Object.entries(files).map(([path, value]) => {
      const { body, type = 'text/plain; charset=utf-8', encoding = null } =
        typeof value === 'string' || Buffer.isBuffer(value) ? { body: value } : value;
      const bytes = Buffer.from(body);
      this.set(fileKey(id, path), bytes);
      return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), type, encoding };
    });
    this.set(metaKey(id), JSON.stringify({ title, created: '2026-01-01T00:00:00.000Z', expires, files: list }));
    return list;
  }
}
