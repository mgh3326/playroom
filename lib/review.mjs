// `review spec.json -o DIR`: checks a spec and writes a self-contained page folder.
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOTE_LIMITS, isTask, letters } from '../src/shared.js';
import { LIMITS, Refusal, formatBytes } from './folder.mjs';

/** Written into the folder; `put` reads it and does not upload it. */
export const MARKER = 'playroom-review.json';

export const REVIEW_LIMITS = {
  titleLetters: 100,
  questionLetters: 60,
  marks: 20,
  turnMin: 8,
  turnMax: 36,
  urlLength: 500,
};

const PICTURES = ['.avif', '.gif', '.jpeg', '.jpg', '.png', '.svg', '.webp'];
const FILMS = ['.m4v', '.mov', '.mp4', '.webm'];
const PAGE_FILES = ['app.js', 'style.css'];
const PAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'review-page');

const FIELDS = {
  pair: ['before', 'after'],
  film: ['file', 'marks'],
  turn: ['frames'],
  still: ['file'],
  link: ['url'],
};

const WORDS = {
  ko: {
    good: '좋음',
    fix: '고침',
    unsure: '모름',
    here: '여기',
    before: '전',
    after: '후',
    open: '해 보기',
    send: '보내기',
    cancel: '취소',
    note: '노트',
    play: '재생',
    back: '한 장 앞',
    forward: '한 장 뒤',
    slow: '느리게',
    sound: '소리',
  },
  en: {
    good: 'Good',
    fix: 'Fix',
    unsure: 'Unsure',
    here: 'Here',
    before: 'Before',
    after: 'After',
    open: 'Try it',
    send: 'Send',
    cancel: 'Cancel',
    note: 'Note',
    play: 'Play',
    back: 'Back one',
    forward: 'On one',
    slow: 'Slow',
    sound: 'Sound',
  },
};

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function onlyFields(value, names, where) {
  const extra = Object.keys(value).find((name) => !names.includes(name));
  if (extra !== undefined) throw new Refusal(`${where}: unknown field "${extra}"`);
}

function textField(value, name, max, where) {
  if (typeof value !== 'string' || !value.trim()) throw new Refusal(`${where}: ${name} is missing`);
  if (letters(value.trim()) > max) throw new Refusal(`${where}: ${name} has more than ${max} letters`);
  return value.trim();
}

function checkLink(url, where) {
  const refusal = new Refusal(`${where}: url must start with https:// or /p/`);
  if (typeof url !== 'string' || url.length > REVIEW_LIMITS.urlLength || /[\p{Cc}\s\\]/u.test(url)) throw refusal;
  if (url.startsWith('/p/')) return url;
  if (!url.startsWith('https://') || !URL.canParse(url)) throw refusal;
  return url;
}

/** One picture or film next to the spec. Anything outside that folder is refused. */
async function source(root, path, kinds, where) {
  if (typeof path !== 'string' || !path) throw new Refusal(`${where}: a file name is missing`);
  const parts = path.split(/[/\\]/);
  if (isAbsolute(path) || parts.some((part) => part.startsWith('.') && part !== '.')) {
    throw new Refusal(`${where}: ${path} must be a path inside the spec's folder, without dot files`);
  }
  const suffix = extname(path).toLowerCase();
  if (!kinds.includes(suffix)) throw new Refusal(`${where}: ${path} must be one of ${kinds.join(' ')}`);
  const abs = resolve(root, path);
  const info = await lstat(abs).catch(() => null);
  if (!info) throw new Refusal(`${where}: no such file: ${path}`);
  if (!info.isFile()) throw new Refusal(`${where}: not a regular file: ${path}`);
  if (!(await realpath(abs)).startsWith(root + sep)) throw new Refusal(`${where}: ${path} leads outside the spec's folder`);
  if (info.size > LIMITS.fileBytes) throw new Refusal(`${where}: file above ${formatBytes(LIMITS.fileBytes)}: ${path}`);
  return { abs, suffix, size: info.size };
}

async function checkItem(item, number, root) {
  const where = `item ${number}`;
  if (!isObject(item)) throw new Refusal(`${where}: not an object`);
  if (!Object.hasOwn(FIELDS, item.type)) {
    throw new Refusal(`${where}: type must be one of ${Object.keys(FIELDS).join(', ')}`);
  }
  onlyFields(item, ['type', 'question', ...FIELDS[item.type]], where);
  const question = textField(item.question, 'question', REVIEW_LIMITS.questionLetters, where);
  const checked = { type: item.type, question, files: {} };

  const take = async (name, path, kinds) => {
    const file = await source(root, path, kinds, where);
    checked.files[name] = { ...file, to: `media/${number}-${name}${file.suffix}` };
    return checked.files[name];
  };

  if (item.type === 'pair') {
    await take('before', item.before, PICTURES);
    await take('after', item.after, PICTURES);
  } else if (item.type === 'still') {
    await take('still', item.file, PICTURES);
  } else if (item.type === 'film') {
    await take('film', item.file, FILMS);
    const marks = item.marks ?? [];
    const usable =
      Array.isArray(marks) &&
      marks.length <= REVIEW_LIMITS.marks &&
      marks.every((mark) => typeof mark === 'number' && mark >= 0 && mark <= 86_400);
    if (!usable) throw new Refusal(`${where}: marks must be up to ${REVIEW_LIMITS.marks} numbers of seconds`);
    checked.marks = [...marks].sort((a, b) => a - b);
  } else if (item.type === 'turn') {
    const { turnMin, turnMax } = REVIEW_LIMITS;
    if (!Array.isArray(item.frames) || item.frames.length < turnMin || item.frames.length > turnMax) {
      throw new Refusal(`${where}: frames must list ${turnMin} to ${turnMax} pictures`);
    }
    checked.frames = [];
    for (const [index, path] of item.frames.entries()) checked.frames.push(await take(`turn${index + 1}`, path, PICTURES));
  } else {
    checked.url = checkLink(item.url, where);
  }
  return checked;
}

/** Reads and checks a spec, or throws a Refusal naming the first broken rule. */
export async function readSpec(specPath) {
  let text;
  try {
    text = await readFile(specPath, 'utf8');
  } catch {
    throw new Refusal(`cannot read the spec: ${specPath}`);
  }
  let spec;
  try {
    spec = JSON.parse(text);
  } catch {
    throw new Refusal('the spec is not JSON');
  }
  if (!isObject(spec)) throw new Refusal('the spec must be a JSON object');
  onlyFields(spec, ['title', 'language', 'task', 'items'], 'spec');
  const title = textField(spec.title, 'title', REVIEW_LIMITS.titleLetters, 'spec');
  if (!Object.hasOwn(WORDS, spec.language)) throw new Refusal('spec: language must be "ko" or "en"');
  if (spec.task !== undefined && !isTask(spec.task)) throw new Refusal('spec: task must be a whole number above 0');
  if (!Array.isArray(spec.items) || spec.items.length < 1 || spec.items.length > NOTE_LIMITS.items) {
    throw new Refusal(`spec: items must list 1 to ${NOTE_LIMITS.items} items`);
  }
  const root = await realpath(dirname(resolve(specPath)));
  const items = [];
  for (const [index, item] of spec.items.entries()) items.push(await checkItem(item, index + 1, root));

  const files = items.flatMap((item) => Object.values(item.files));
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > LIMITS.folderBytes) throw new Refusal(`the files are above ${formatBytes(LIMITS.folderBytes)} in total`);
  return { title, language: spec.language, task: spec.task ?? null, items, files, total };
}

const escape = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const button = (attributes, label) => `<button type="button" ${attributes}>${label}</button>`;

/** The picture area of one item. Only the first picture of the page loads by itself. */
function stage(item, words, first) {
  const src = (file, eager) => (eager ? `src="${file.to}" fetchpriority="high"` : `data-src="${file.to}"`);
  const picture = (file, name, eager) => `<img class="${name}" ${src(file, eager)} alt="${escape(item.question)}" draggable="false">`;
  if (item.type === 'pair') {
    return `<div class="stage"><div class="frame">
${picture(item.files.before, 'before', first)}
<div class="after-clip">${picture(item.files.after, 'after', false)}</div>
<div class="divider"><span></span></div>
<b class="tag left">${words.before}</b><b class="tag right">${words.after}</b>
</div></div>`;
  }
  if (item.type === 'still') {
    return `<div class="stage"><div class="frame">${picture(item.files.still, 'still', first)}</div></div>`;
  }
  if (item.type === 'turn') {
    const frames = item.frames.map((file, index) => picture(file, index ? 'turn' : 'turn on', first && !index));
    return `<div class="stage"><div class="frame">${frames.join('')}<b class="tag right count">1 / ${item.frames.length}</b></div></div>`;
  }
  if (item.type === 'film') {
    return `<div class="stage"><div class="frame"><video data-src="${item.files.film.to}" muted loop playsinline preload="none"></video><b class="tag left time">0:00.0</b></div></div>
<div class="film">
${button('class="play" aria-pressed="false"', words.play)}
${button('class="back"', words.back)}
${button('class="forward"', words.forward)}
${button('class="slow" aria-pressed="false"', `¼ ${words.slow}`)}
${button('class="sound" aria-pressed="false"', words.sound)}
</div>${
      item.marks.length
        ? `\n<div class="marks">${item.marks.map((t) => button(`class="mark" data-t="${t}"`, `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`)).join('')}</div>`
        : ''
    }`;
  }
  return `<div class="stage"><a class="try" href="${escape(item.url)}" target="_blank" rel="noopener noreferrer">${words.open}</a></div>`;
}

export function pageHtml({ title, language, items }) {
  const words = WORDS[language];
  const sections = items.map(
    (item, index) => `<section class="item" data-item="${index + 1}" data-type="${item.type}">
<h2>${escape(item.question)}</h2>
${stage(item, words, index === 0)}
<div class="notes">
<div class="choices">
${button('data-choice="good" aria-pressed="false"', words.good)}
${button('data-choice="fix" aria-pressed="false"', words.fix)}
${button('data-choice="unsure" aria-pressed="false"', words.unsure)}
${button('class="here" aria-pressed="false"', words.here)}
</div>
<p class="status" role="status"></p>
</div>
</section>`,
  );
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${escape(title)}</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="style.css">
<script src="app.js" defer></script>
</head>
<body>
<header>
<div class="progress">${items.map((_, index) => `<i${index ? '' : ' class="done"'}></i>`).join('')}</div>
<p><span class="title">${escape(title)}</span><span class="place">1 / ${items.length}</span></p>
</header>
<main>
${sections.join('\n')}
</main>
<dialog>
<label for="text">${words.note}</label>
<textarea id="text" rows="4"></textarea>
<p class="length"></p>
<div class="actions">
${button('class="cancel"', words.cancel)}
${button('class="send"', words.send)}
</div>
</dialog>
</body>
</html>
`;
}

/** Writes the page folder. Returns what `review` reports. */
export async function buildReview(specPath, outDir) {
  const spec = await readSpec(specPath);
  const there = await readdir(outDir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw new Refusal(`not a folder: ${outDir}`);
  });
  if (there.length) throw new Refusal(`${outDir} is not empty; name a new folder`);

  await mkdir(join(outDir, 'media'), { recursive: true });
  for (const file of spec.files) await copyFile(file.abs, join(outDir, file.to));
  for (const name of PAGE_FILES) await copyFile(join(PAGE_DIR, name), join(outDir, name));
  await writeFile(join(outDir, 'index.html'), pageHtml(spec));
  await writeFile(join(outDir, MARKER), `${JSON.stringify({ notes: { items: spec.items.length, task: spec.task } })}\n`);
  return { items: spec.items.length, total: spec.total };
}
