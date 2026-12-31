// R2 through Cloudflare's REST API. Errors never carry the address that was
// called, because it holds the account id.

export class StoreError extends Error {
  constructor(message, { status, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const TIMEOUT_MS = 15 * 60 * 1000;

export function restStore({ accountId, token, bucket, fetch = globalThis.fetch }) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects`;
  const objectUrl = (key) => `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;

  /** Returns the body text, or null for a missing object when `missing` is set. */
  async function call(what, url, { method = 'GET', body, headers = {}, missing = false } = {}) {
    let response;
    let text;
    try {
      response = await fetch(url, {
        method,
        body,
        headers: { ...headers, Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await response.text();
    } catch {
      throw new StoreError(`${what} failed: network error`);
    }
    if (response.ok) return text;

    let detail = '';
    try {
      detail = JSON.parse(text)
        .errors.map((error) => `${error.code} ${error.message}`)
        .join('; ');
    } catch {
      // Not the API's JSON envelope; the status is enough.
    }
    // A missing bucket is also a 404 and must not read as "no such object".
    if (missing && response.status === 404 && !/bucket/i.test(detail)) return null;
    throw new StoreError(`${what} failed: HTTP ${response.status}${detail ? ` (${detail})` : ''}`, {
      status: response.status,
      retryAfter: Number(response.headers.get('retry-after')) || undefined,
    });
  }

  return {
    async list(prefix) {
      const objects = [];
      let cursor;
      do {
        const query = new URLSearchParams({ per_page: '1000' });
        if (prefix) query.set('prefix', prefix);
        if (cursor) query.set('cursor', cursor);
        const text = await call('listing the bucket', `${base}?${query}`);
        let page;
        try {
          page = JSON.parse(text);
        } catch {
          page = null;
        }
        const truncated = page?.result_info?.is_truncated;
        cursor = truncated ? page.result_info.cursor : undefined;
        // A short listing would let the 2 GB limit and rm miss objects.
        if (page?.success !== true || !Array.isArray(page.result) || (truncated && !cursor)) {
          throw new StoreError('listing the bucket failed: unexpected answer');
        }
        for (const object of page.result) objects.push({ key: object.key, size: Number(object.size) });
      } while (cursor);
      return objects;
    },
    get: (key) => call(`reading ${key}`, objectUrl(key), { missing: true }),
    async put(key, body, type) {
      await call(`uploading ${key}`, objectUrl(key), { method: 'PUT', body, headers: { 'Content-Type': type } });
    },
    async delete(key) {
      await call(`removing ${key}`, objectUrl(key), { method: 'DELETE', missing: true });
    },
  };
}
