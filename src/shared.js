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

// Review notes. The log lives outside p/, so removing a folder keeps its notes.
export const NOTE_LIMITS = {
  items: 100,
  textLetters: 500,
  bodyBytes: 2000,
  perPage: 200,
  perHour: 60,
  perRead: 100,
};
export const CHOICES = ['good', 'fix', 'unsure'];
export const LOG_PREFIX = 'notes/log/';
export const HEAD_KEY = 'notes/head';
export const stateKey = (id) => `p/${id}/notes-state.json`;
// Fixed width, so the order of the names is the order of the numbers.
export const logKey = (seq) => `${LOG_PREFIX}${String(seq).padStart(16, '0')}`;
export const seqOf = (key) => Number(key.slice(LOG_PREFIX.length));
export const isCursor = (value) => /^(0|[1-9]\d{0,15})$/.test(value) && Number.isSafeInteger(Number(value));

/** Letters as a person counts them: code points of the composed form. */
export const letters = (text) => [...text.normalize('NFC')].length;

export const isTask = (value) => Number.isSafeInteger(value) && value > 0;

/** What meta.json says about notes, or null when the page takes none. */
export function notesSettings(meta) {
  const notes = meta?.notes;
  const usable =
    Number.isInteger(notes?.items) &&
    notes.items >= 1 &&
    notes.items <= NOTE_LIMITS.items &&
    (notes.task === null || isTask(notes.task));
  return usable ? notes : null;
}

/** A stored log entry, or null for the empty marker left where an old one was. */
export function parseNote(text) {
  try {
    const note = JSON.parse(text);
    return typeof note?.id === 'string' ? note : null;
  } catch {
    return null;
  }
}
