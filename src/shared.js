// Rules the worker and the command must agree on: ids, object keys, meta.json.

// Lower case letters and digits without 0 1 l o: 32 symbols, 26 of them = 130 bits.
export const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
export const ID_LENGTH = 26;
const ID_PATTERN = new RegExp(`^[${ID_ALPHABET}]{${ID_LENGTH}}$`);

export const isId = (value) => ID_PATTERN.test(value);
export const prefixOf = (id) => `p/${id}/`;
export const metaKey = (id) => `p/${id}/meta.json`;
export const fileKey = (id, path) => `p/${id}/files/${path}`;

/** Returns the meta object, or null when the text is not a usable meta.json. */
export function parseMeta(text) {
  let meta;
  try {
    meta = JSON.parse(text);
  } catch {
    return null;
  }
  const usable =
    typeof meta?.title === 'string' &&
    typeof meta.expires === 'string' &&
    Number.isFinite(Date.parse(meta.expires)) &&
    Array.isArray(meta.files) &&
    meta.files.every(
      (file) =>
        typeof file?.path === 'string' &&
        Number.isSafeInteger(file.size) &&
        typeof file.sha256 === 'string' &&
        typeof file.type === 'string',
    );
  return usable ? meta : null;
}

/** A folder is expired from the exact instant written in meta.json. */
export const isExpired = (meta, now) => now >= Date.parse(meta.expires);
