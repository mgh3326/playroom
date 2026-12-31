// An in-memory stand-in for both sides of R2: the worker's binding and the
// command's store. Not a test file of its own.
import { createHash } from 'node:crypto';
import { fileKey, metaKey } from '../src/shared.js';

export class FakeBucket {
  objects = new Map();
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
    const describe = (body) => ({ size: body.length });
    return {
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
