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

export const PLAY_CONFIG_FILE = 'playroom-play.json';
export const PLAY_RESERVED = ['~play', '~step'];
export const PLAY_LIMITS = {
  readyAfterMs: 60_000,
  readyDefaultMs: 3_000,
  maxActionSeconds: 10,
  maxParts: 5,
  turnSeconds: 0.5,
  stepsPerSecond: 60,
};

const PLAY_BUILTINS = [
  '누르기',
  '누르고',
  'press',
  'tap',
  '끌기',
  'drag',
  '키',
  'key',
  '기다리기',
  'wait',
];

/** A playroom-play.json that is not the shape the page accepts. */
export class PlayConfigError extends Error {}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const onlyFields = (value, names, where) => {
  const extra = Object.keys(value).find((name) => !names.includes(name));
  if (extra !== undefined) throw new PlayConfigError(`${where}: unknown field "${extra}"`);
};
const fraction = (value, where) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new PlayConfigError(`${where}: must be a number from 0 to 1`);
  }
  return value;
};
const point = (value, where) => {
  if (!isObject(value)) throw new PlayConfigError(`${where}: must be { x, y }`);
  onlyFields(value, ['x', 'y'], where);
  return { x: fraction(value.x, `${where}.x`), y: fraction(value.y, `${where}.y`) };
};
const word = (value, where) => {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
    throw new PlayConfigError(`${where}: must be a non-empty word or phrase`);
  }
  if ([...value].length > 60 || /[\p{Cc}+]/u.test(value)) {
    throw new PlayConfigError(`${where}: must be at most 60 letters, without line breaks or "+"`);
  }
  return value;
};

/** The checked playroom-play.json value, or throws PlayConfigError. */
export function checkPlayConfig(value) {
  if (!isObject(value)) throw new PlayConfigError('must be a JSON object');
  onlyFields(value, ['readyAfterMs', 'size', 'controls'], 'playroom-play.json');
  const size = value.size === undefined ? '390x844' : value.size;
  if (size !== '390x844' && size !== '844x390') {
    throw new PlayConfigError('size: expected "390x844" or "844x390"');
  }
  const readyAfterMs = value.readyAfterMs === undefined ? PLAY_LIMITS.readyDefaultMs : value.readyAfterMs;
  if (!Number.isInteger(readyAfterMs) || readyAfterMs < 0 || readyAfterMs > PLAY_LIMITS.readyAfterMs) {
    throw new PlayConfigError(`readyAfterMs: must be a whole number from 0 to ${PLAY_LIMITS.readyAfterMs}`);
  }
  const controls = {};
  const putControl = (name, spec) => {
    Object.defineProperty(controls, name, { value: spec, enumerable: true, writable: true, configurable: true });
  };
  if (value.controls !== undefined) {
    if (!isObject(value.controls)) throw new PlayConfigError('controls: must be an object');
    for (const [name, spec] of Object.entries(value.controls)) {
      if (PLAY_BUILTINS.includes(name)) throw new PlayConfigError(`control "${name}": a built-in word`);
      word(name, 'control name');
      if (!isObject(spec)) throw new PlayConfigError(`control "${name}": must be an object`);
      const kinds = ['hold', 'wheel'].filter((kind) => spec[kind] !== undefined);
      if (kinds.length !== 1) throw new PlayConfigError(`control "${name}": needs exactly one of hold or wheel`);
      const kind = kinds[0];
      onlyFields(spec, [kind, ...(kind === 'wheel' ? ['release'] : [])], `control "${name}"`);
      if (kind === 'hold') {
        putControl(name, { hold: point(spec.hold, `control "${name}".hold`) });
        continue;
      }
      const wheel = spec.wheel;
      if (!isObject(wheel)) throw new PlayConfigError(`control "${name}".wheel: must be an object`);
      const centreKey = wheel.centre !== undefined ? 'centre' : 'center';
      const startKey = ['startAngle', 'start_angle', 'start'].find((key) => wheel[key] !== undefined) ?? 'startAngle';
      onlyFields(wheel, [centreKey, 'radius', startKey], `control "${name}".wheel`);
      const centre = point(wheel[centreKey], `control "${name}".wheel.${centreKey}`);
      const radius = wheel.radius;
      if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0 || radius > 1) {
        throw new PlayConfigError(`control "${name}".wheel.radius: must be a number above 0 and at most 1`);
      }
      const startAngle = wheel[startKey];
      if (typeof startAngle !== 'number' || !Number.isFinite(startAngle) || Math.abs(startAngle) > 3600) {
        throw new PlayConfigError(`control "${name}".wheel.${startKey}: must be a number of degrees`);
      }
      const release = spec.release === undefined ? `${name} 놓기` : word(spec.release, `control "${name}".release`);
      if (PLAY_BUILTINS.includes(release) || release === name) {
        throw new PlayConfigError(`control "${name}".release: must be its own word or phrase`);
      }
      putControl(name, { wheel: { centre, radius, startAngle }, release });
    }
    const names = Object.keys(controls);
    const releases = new Map();
    for (const [name, spec] of Object.entries(controls)) {
      if (spec.release) {
        if (names.includes(spec.release)) {
          throw new PlayConfigError(`release "${spec.release}": collides with a control name`);
        }
        if (releases.has(spec.release)) {
          throw new PlayConfigError(`release "${spec.release}": used by two controls`);
        }
        releases.set(spec.release, name);
      }
    }
  }
  return { readyAfterMs, size, controls };
}

/** Reads JSON text, throwing PlayConfigError when it is not usable. */
export function parsePlayConfig(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PlayConfigError('not JSON');
  }
  return checkPlayConfig(value);
}
