// The review page: one item a screen, gestures on the pictures, and notes that
// wait on the phone until the server has them.
'use strict';

const SAY = {
  ko: {
    tap: '그림에서 자리를 눌러 주세요',
    sending: '보내는 중…',
    sent: '보냈어요',
    waiting: '폰에 저장했어요. 연결되면 보냅니다',
    full: '이 페이지에는 노트를 더 보낼 수 없어요',
    expired: '링크가 만료돼 보내지 못했어요',
    refused: '보내지 못했어요',
    long: '글이 너무 길어요',
  },
  en: {
    tap: 'Tap the spot on the picture',
    sending: 'Sending…',
    sent: 'Sent',
    waiting: 'Saved on this phone. It goes out when you are online',
    full: 'This page takes no more notes',
    expired: 'The link has expired; this was not sent',
    refused: 'This could not be sent',
    long: 'The text is too long',
  },
};

const say = SAY[document.documentElement.lang] ?? SAY.en;
const TEXT_LETTERS = 500;
const BODY_BYTES = 2000;
const ZOOM = 2.5;
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

const deck = document.querySelector('main');
const items = [...deck.querySelectorAll('.item')];
const dialog = document.querySelector('dialog');
const textarea = dialog.querySelector('textarea');
const label = dialog.querySelector('label');
const noteWord = label.textContent;

// ---- storage: one entry for each note, so two tabs never overwrite each other

const PREFIX = `playroom:${location.pathname.replace(/index\.html$/, '')}:`;
const memory = new Map();
const store = {
  keys() {
    const found = new Set(memory.keys());
    try {
      for (let i = 0; i < localStorage.length; i += 1) found.add(localStorage.key(i));
    } catch {
      // Storage is switched off; what is in memory still goes out.
    }
    return [...found].filter((key) => key.startsWith(PREFIX));
  },
  get(name) {
    try {
      return localStorage.getItem(PREFIX + name) ?? memory.get(PREFIX + name) ?? null;
    } catch {
      return memory.get(PREFIX + name) ?? null;
    }
  },
  set(name, value) {
    try {
      localStorage.setItem(PREFIX + name, value);
    } catch {
      memory.set(PREFIX + name, value);
    }
  },
  remove(name) {
    memory.delete(PREFIX + name);
    try {
      localStorage.removeItem(PREFIX + name);
    } catch {
      // Nothing was stored there.
    }
  },
};

// ---- sending

const waiting = () =>
  store
    .keys()
    .filter((key) => key.startsWith(`${PREFIX}note:`))
    .map((key) => {
      const name = key.slice(PREFIX.length);
      try {
        return { name, ...JSON.parse(store.get(name)) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.order - b.order);

const outcome = new Map(); // item number -> what happened to its last note
let sending = false;
let retry;
let delay = 5000;

function showStatus() {
  const queued = waiting();
  items.forEach((section, index) => {
    const number = index + 1;
    const mine = queued.filter((entry) => entry.item === number).length;
    const status = section.querySelector('.status');
    let text = outcome.get(number) ?? '';
    if (mine) text = sending && navigator.onLine ? say.sending : `${say.waiting} (${mine})`;
    if (section.dataset.arming) text = say.tap;
    status.textContent = text;
  });
}

function later(seconds) {
  clearTimeout(retry);
  retry = setTimeout(flush, seconds ? seconds * 1000 : delay);
  delay = Math.min(delay * 2, 60_000);
}

/** A refused answer is not shown as given, so it can be tapped again. */
function forget(entry) {
  const { choice, text } = JSON.parse(entry.body);
  if (text !== undefined || store.get(`choice:${entry.item}`) !== choice) return;
  store.remove(`choice:${entry.item}`);
  mark(items[entry.item - 1], null);
}

const mark = (section, choice) => {
  for (const button of section.querySelectorAll('[data-choice]')) {
    button.setAttribute('aria-pressed', String(button.dataset.choice === choice));
  }
};

/** Sends one stored note. True when it is settled, false when it has to wait. */
async function deliver(entry) {
  let response;
  let answer;
  try {
    response = await fetch('notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: entry.body,
      signal: AbortSignal.timeout(20_000),
    });
    if (response.ok) answer = await response.json();
  } catch {
    later();
    return false;
  }
  if (response.ok) {
    // Only an id from the server counts: a sign-in page of some network does not.
    if (typeof answer?.id !== 'string') {
      later();
      return false;
    }
    outcome.set(entry.item, say.sent);
  } else if (response.status === 429 || response.status === 408 || response.status >= 500) {
    later(Number(response.headers.get('Retry-After')) || 0);
    return false;
  } else {
    outcome.set(entry.item, { 409: say.full, 410: say.expired, 413: say.long }[response.status] ?? say.refused);
    forget(entry);
  }
  delay = 5000;
  store.remove(entry.name);
  return true;
}

async function flush() {
  if (sending) return;
  sending = true;
  clearTimeout(retry);
  try {
    for (let entry = waiting()[0]; entry && navigator.onLine; entry = waiting()[0]) {
      showStatus();
      if (!(await deliver(entry))) break;
    }
  } finally {
    sending = false;
    showStatus();
  }
}

function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(26)), (byte) => ALPHABET[byte % 32]).join('');
}

const bytesOf = (note) => new TextEncoder().encode(JSON.stringify(note)).length;

function send(note) {
  const key = newKey();
  const body = JSON.stringify({ key, ...note });
  outcome.delete(note.item);
  store.set(`note:${key}`, JSON.stringify({ item: note.item, order: Date.now(), body }));
  showStatus();
  flush();
}

window.addEventListener('online', flush);
window.addEventListener('offline', showStatus);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && flush());

// ---- pictures and film load when their item is near

function load(section) {
  for (const element of section?.querySelectorAll('[data-src]') ?? []) {
    element.src = element.dataset.src;
    element.removeAttribute('data-src');
    if (element.tagName === 'VIDEO') element.preload = 'auto';
  }
}

/** Gives the frame the shape of its picture, so a tap maps straight onto it. */
function fit(frame) {
  const media = frame.querySelector('img, video');
  const width = media.naturalWidth ?? media.videoWidth;
  const height = media.naturalHeight ?? media.videoHeight;
  const stage = frame.parentElement;
  if (!width || !height || !stage.clientWidth) return;
  const scale = Math.min(stage.clientWidth / width, stage.clientHeight / height);
  frame.style.width = `${width * scale}px`;
  frame.style.height = `${height * scale}px`;
}

const frames = [...document.querySelectorAll('.frame')];
for (const frame of frames) {
  const media = frame.querySelector('img, video');
  media.addEventListener(media.tagName === 'VIDEO' ? 'loadedmetadata' : 'load', () => fit(frame));
  if (media.complete) fit(frame);
}
new ResizeObserver(() => frames.forEach(fit)).observe(deck);

// ---- which item is on the screen

let current = -1;
function arrive(index) {
  if (index === current) return;
  current = index;
  for (const section of items) {
    disarm(section);
    section.querySelector('video')?.pause();
  }
  load(items[index]);
  load(items[index + 1]);
  load(items[index - 1]);
  document.querySelectorAll('.progress i').forEach((bar, i) => bar.classList.toggle('done', i <= index));
  document.querySelector('.place').textContent = `${index + 1} / ${items.length}`;
  const video = items[index].querySelector('video');
  if (video) {
    video.muted = true;
    items[index].querySelector('.sound').setAttribute('aria-pressed', 'false');
    video.play().catch(() => {});
  }
  showStatus();
}

const onScroll = () => arrive(Math.max(0, Math.min(items.length - 1, Math.round(deck.scrollTop / deck.clientHeight))));
deck.addEventListener('scroll', onScroll, { passive: true });

// ---- pins and the text box

const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

let draft = null; // { section, where, prefix }

function disarm(section) {
  delete section.dataset.arming;
  section.querySelector('.here').setAttribute('aria-pressed', 'false');
  section.querySelector('.frame')?.classList.remove('arming');
}

function placePin(frame, x, y) {
  frame.querySelector('.pin')?.remove();
  const pin = document.createElement('i');
  pin.className = 'pin';
  pin.style.left = `${x * 100}%`;
  pin.style.top = `${y * 100}%`;
  frame.append(pin);
}

function openBox(section, where, prefix = '') {
  draft = { section, where, prefix };
  textarea.value = '';
  // A film has no dot to show for its pin, so the box names the moment.
  label.textContent = where && 't' in where ? `${noteWord} · ${clock(where.t)}` : noteWord;
  count();
  dialog.showModal();
  textarea.focus();
}

const noteFor = (section) => ({
  item: Number(section.dataset.item),
  ...(store.get(`choice:${section.dataset.item}`) ? { choice: store.get(`choice:${section.dataset.item}`) } : {}),
});

function draftNote() {
  return { ...noteFor(draft.section), ...(draft.where ? { where: draft.where } : {}), text: draft.prefix + textarea.value.trim() };
}

function count() {
  const length = [...(draft.prefix + textarea.value.trim()).normalize('NFC')].length;
  const tooLong = length > TEXT_LETTERS || bytesOf({ key: 'k'.repeat(26), ...draftNote() }) > BODY_BYTES;
  const line = dialog.querySelector('.length');
  line.textContent = tooLong ? `${say.long} · ${length} / ${TEXT_LETTERS}` : `${length} / ${TEXT_LETTERS}`;
  dialog.querySelector('.send').disabled = tooLong || !textarea.value.trim();
}

textarea.addEventListener('input', count);
dialog.querySelector('.cancel').addEventListener('click', () => dialog.close());
dialog.querySelector('.send').addEventListener('click', () => {
  send(draftNote());
  draft.sent = true;
  dialog.close();
});
dialog.addEventListener('close', () => {
  if (!draft.sent) draft.section.querySelector('.pin')?.remove();
});

for (const section of items) {
  const number = Number(section.dataset.item);
  mark(section, store.get(`choice:${number}`));

  for (const button of section.querySelectorAll('[data-choice]')) {
    button.addEventListener('click', () => {
      // The same answer twice is one answer.
      if (store.get(`choice:${number}`) === button.dataset.choice) return;
      store.set(`choice:${number}`, button.dataset.choice);
      mark(section, button.dataset.choice);
      send({ item: number, choice: button.dataset.choice });
    });
  }

  section.querySelector('.here').addEventListener('click', (event) => {
    const frame = section.querySelector('.frame');
    if (!frame) return openBox(section, null); // a link has nothing to point at
    if (section.dataset.arming) disarm(section);
    else {
      section.dataset.arming = 'yes';
      frame.classList.add('arming');
      event.currentTarget.setAttribute('aria-pressed', 'true');
      frame.querySelector('.pin')?.remove();
    }
    showStatus();
  });
}

// ---- gestures on a picture or film

const clamp = (value, max = 1) => Math.max(0, Math.min(max, value));
const round = (value) => Math.round(value * 1000) / 1000;

/**
 * Calls tap, drag and twice for one finger on `element`. A tap is taken from the
 * click that ends it: a box opened any earlier would lose the keyboard to the
 * mouse events a browser still sends after a touch.
 */
function gestures(element, { tap, start, drag, twice }) {
  let press = null;
  let dragged = false;
  let lastTap = null;
  element.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary) return;
    dragged = false;
    press = { x: event.clientX, y: event.clientY, target: event.target };
    element.setPointerCapture(event.pointerId);
    start?.(event, press);
  });
  element.addEventListener('pointermove', (event) => {
    if (!press || !event.isPrimary) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (!dragged && Math.hypot(dx, dy) < 8) return;
    dragged = true;
    drag?.(event, press, dx, dy);
  });
  for (const type of ['pointerup', 'pointercancel']) element.addEventListener(type, () => (press = null));
  element.addEventListener('click', (event) => {
    if (dragged) return;
    const now = event.timeStamp;
    if (twice && lastTap && now - lastTap.at < 320 && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 40) {
      lastTap = null;
      twice(event);
      return;
    }
    lastTap = { at: now, x: event.clientX, y: event.clientY };
    tap?.(event);
  });
}

/** Where on the picture a touch landed, 0 to 1 each way, whatever the enlargement. */
function spot(event, media) {
  const box = media.getBoundingClientRect();
  return { x: round(clamp((event.clientX - box.left) / box.width)), y: round(clamp((event.clientY - box.top) / box.height)) };
}

/** A tap while "here" is on: set the pin and ask for the words. */
function pinPicture(event, section, frame, media, prefix) {
  if (!section.dataset.arming) return false;
  const where = spot(event, media);
  const box = media.getBoundingClientRect();
  const around = frame.getBoundingClientRect();
  placePin(
    frame,
    clamp((box.left + where.x * box.width - around.left) / around.width),
    clamp((box.top + where.y * box.height - around.top) / around.height),
  );
  disarm(section);
  showStatus();
  openBox(section, where, prefix);
  return true;
}

function setUpPair(section, frame) {
  const pictures = [...frame.querySelectorAll('img')];
  let zoom = null; // { x, y } shift of both pictures while enlarged

  const apply = () => {
    const transform = zoom ? `translate(${zoom.x}px, ${zoom.y}px) scale(${ZOOM})` : '';
    for (const picture of pictures) picture.style.transform = transform;
    frame.classList.toggle('zoomed', Boolean(zoom));
    frame.querySelector('.pin')?.remove();
  };
  const within = (value, size) => Math.min(0, Math.max(size * (1 - ZOOM), value));
  const follow = (event) => {
    const box = frame.getBoundingClientRect();
    frame.style.setProperty('--cut', `${clamp((event.clientX - box.left) / box.width) * 100}%`);
  };

  gestures(frame, {
    start: (event, press) => {
      press.divider = Boolean(press.target.closest('.divider'));
      press.from = zoom && { ...zoom };
    },
    drag: (event, press, dx, dy) => {
      // Enlarged, a drag moves both pictures and the handle moves the divider.
      if (!press.from || press.divider) {
        if (press.divider || Math.abs(dx) >= Math.abs(dy)) press.across = true;
        if (press.across) follow(event);
        return;
      }
      zoom = { x: within(press.from.x + dx, frame.clientWidth), y: within(press.from.y + dy, frame.clientHeight) };
      apply();
    },
    tap: (event) => pinPicture(event, section, frame, pictures[0], ''),
    twice: (event) => {
      if (zoom) zoom = null;
      else {
        const box = frame.getBoundingClientRect();
        zoom = {
          x: within((event.clientX - box.left) * (1 - ZOOM), box.width),
          y: within((event.clientY - box.top) * (1 - ZOOM), box.height),
        };
      }
      apply();
    },
  });
}

function setUpTurn(section, frame) {
  const pictures = [...frame.querySelectorAll('img')];
  const counter = frame.querySelector('.count');
  let shown = 0;
  const show = (index) => {
    const next = ((index % pictures.length) + pictures.length) % pictures.length;
    if (next === shown) return;
    pictures[shown].classList.remove('on');
    pictures[next].classList.add('on');
    shown = next;
    counter.textContent = `${shown + 1} / ${pictures.length}`;
    frame.querySelector('.pin')?.remove();
  };
  gestures(frame, {
    start: (event, press) => (press.from = shown),
    drag: (event, press, dx) => {
      // One turn takes about one swipe across the picture.
      const step = Math.max(8, frame.clientWidth / pictures.length);
      show(press.from + Math.round(dx / step));
    },
    // The note's place has no field for the side, so the words carry it.
    tap: (event) => pinPicture(event, section, frame, pictures[shown], `#${shown + 1} `),
  });
}

function setUpFilm(section, frame) {
  const video = frame.querySelector('video');
  const time = frame.querySelector('.time');
  const [play, slow, sound] = ['.play', '.slow', '.sound'].map((name) => section.querySelector(name));
  let frameLength = 0; // measured while playing; 1/30 s until then
  let shownAt = null;
  let lastSeen = null;

  const position = () => shownAt ?? video.currentTime;
  const showTime = () => (time.textContent = clock(position()));

  if (video.requestVideoFrameCallback) {
    const each = (now, data) => {
      const gap = lastSeen === null ? 0 : data.mediaTime - lastSeen;
      if (!video.paused && gap > 0.004 && gap < 0.2) frameLength = Math.min(frameLength || gap, gap);
      lastSeen = data.mediaTime;
      shownAt = data.mediaTime;
      showTime();
      video.requestVideoFrameCallback(each);
    };
    video.requestVideoFrameCallback(each);
  } else video.addEventListener('timeupdate', showTime);

  video.addEventListener('play', () => play.setAttribute('aria-pressed', 'true'));
  video.addEventListener('pause', () => play.setAttribute('aria-pressed', 'false'));
  const toggle = () => (video.paused ? video.play().catch(() => {}) : video.pause());
  const seek = (to) => {
    video.pause();
    frame.querySelector('.pin')?.remove();
    video.currentTime = clamp(to, video.duration || to);
    if (!video.requestVideoFrameCallback) showTime();
  };
  // To the middle of the neighbouring picture, so rounding cannot land back.
  const step = (pictures) => {
    const length = frameLength || 1 / 30;
    seek(position() + (pictures + 0.5) * length);
  };

  play.addEventListener('click', toggle);
  section.querySelector('.back').addEventListener('click', () => step(-1));
  section.querySelector('.forward').addEventListener('click', () => step(1));
  slow.addEventListener('click', () => {
    const on = video.playbackRate === 1;
    video.playbackRate = on ? 0.25 : 1;
    slow.setAttribute('aria-pressed', String(on));
  });
  sound.addEventListener('click', () => {
    video.muted = !video.muted;
    sound.setAttribute('aria-pressed', String(!video.muted));
  });
  for (const mark of section.querySelectorAll('.mark')) mark.addEventListener('click', () => seek(Number(mark.dataset.t)));

  gestures(frame, {
    tap: () => {
      if (!section.dataset.arming) return toggle();
      video.pause();
      disarm(section);
      showStatus();
      openBox(section, { t: round(position()) });
    },
  });
}

for (const section of items) {
  const frame = section.querySelector('.frame');
  if (!frame) continue;
  if (section.dataset.type === 'pair') setUpPair(section, frame);
  else if (section.dataset.type === 'turn') setUpTurn(section, frame);
  else if (section.dataset.type === 'film') setUpFilm(section, frame);
  else gestures(frame, { tap: (event) => pinPicture(event, section, frame, frame.querySelector('img'), '') });
}

onScroll();
flush();
