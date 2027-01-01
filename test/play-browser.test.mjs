import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { fileKey } from '../src/shared.js';
import { run as runCommand } from '../lib/commands.mjs';
import { handle } from '../src/worker.js';
import { FakeBucket } from './fake-bucket.mjs';
import { chromePath, launchChrome } from './browser.mjs';
import { writePlayBuild } from './unity-like.mjs';

const SKIP = chromePath() ? false : 'Chrome is not available';
const scratch = await mkdtemp(join(tmpdir(), 'playroom-browser-test-'));
const ENV = {
  CLOUDFLARE_API_TOKEN: 'token-browser-0123456789',
  CLOUDFLARE_ACCOUNT_ID: 'account-browser-0123456789',
  PLAYROOM_ORIGIN: 'http://127.0.0.1',
};

let bucket;
let server;
let port;
let base;
let chrome;
let cdp;
let blockedImage;

async function uploadPlayFolder(name, options, size) {
  const dir = join(scratch, name);
  await writePlayBuild(dir, options);
  if (size) {
    const path = join(dir, 'playroom-play.json');
    const config = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...config, size }));
  }
  const out = [];
  const err = [];
  const code = await runCommand(['put', dir, '--title', '단계 놀이'], {
    env: { ...ENV, PLAYROOM_ORIGIN: base },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    now: () => Date.now(),
    sleep: async () => {},
    createStore: () => bucket.store,
  });
  assert.equal(code, 0, err.join('\n'));
  const url = out.at(-1);
  const id = url.split('/').at(-2);
  return { id, url, panelUrl: `${base}/p/${id}/~play/`, normalUrl: `${base}/p/${id}/` };
}

async function waitInPage(condition, timeout = 15000) {
  return cdp.evaluate(`(async () => {
    const started = performance.now();
    while (performance.now() - started < ${timeout}) {
      try { if (await (${condition})) return true; } catch (e) {}
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('timed out waiting for ' + ${JSON.stringify(String(condition))});
  })()`);
}

async function readyPanel(url) {
  await cdp.navigate(url);
  await waitForFrozenGame();
}

async function waitForFrozenGame() {
  await waitInPage(`(() => {
    const frame = document.querySelector('iframe');
    const status = document.getElementById('status');
    const waiter = frame && frame.contentWindow && frame.contentWindow.__playTest;
    return Boolean(waiter && status && status.textContent.startsWith('멈춤'));
  })()`);
}

async function inFrame(expression) {
  return cdp.evaluate(`(async () => {
    const w = document.querySelector('iframe').contentWindow;
    return await (${expression});
  })()`);
}

async function send(text) {
  return cdp.evaluate(`(async () => {
    try {
      return { ok: true, line: await window.playroomPlay.send(${JSON.stringify(text)}) };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  })()`);
}

async function imageStats(selector) {
  return cdp.evaluate(`(async () => {
    const img = document.querySelector(${JSON.stringify(selector)});
    if (!img) return { missing: true };
    const image = new Image();
    image.src = img.src;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const colors = new Set();
    let opaque = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0) opaque += 1;
      if (colors.size < 12) colors.add(data[i] + ',' + data[i + 1] + ',' + data[i + 2] + ',' + data[i + 3]);
    }
    return { width: image.naturalWidth, height: image.naturalHeight, opaque, colors: colors.size, source: img.src.slice(0, 22) };
  })()`);
}

const frameState = () => inFrame(`({
  frames: w.__playTest.frames,
  timerTicks: w.__playTest.timerTicks,
  intervalTicks: w.__playTest.intervalTicks,
  date: w.Date.now(),
  newDate: new w.Date().getTime(),
  perf: w.performance.now(),
  stamp: w.__playTest.lastFrameStamp,
  pointerDowns: w.__playTest.pointerDowns,
  pointerUps: w.__playTest.pointerUps,
  pointerMoves: w.__playTest.pointerMoves,
  pointerActive: w.__playTest.pointerActive,
  pointerActiveMax: w.__playTest.pointerActiveMax,
  pointerFrames: w.__playTest.pointerFrames,
  keyFrames: w.__playTest.keyFrames,
  lastUpCapture: w.__playTest.lastUpCapture,
  bodyUpCapture: w.__playTest.bodyUpCapture,
  touchActiveMax: w.__playTest.touchActiveMax,
  maxTouchesSeen: w.__playTest.maxTouchesSeen,
  touchStarts: w.__playTest.touchStarts,
  pointerDownStamps: w.__playTest.pointerDownStamps,
  pointerUpStamps: w.__playTest.pointerUpStamps,
  pointerDownEventStamps: w.__playTest.pointerDownEventStamps,
  pointerUpEventStamps: w.__playTest.pointerUpEventStamps,
  pointerDownCoords: w.__playTest.pointerDownCoords,
  pointerUpCoords: w.__playTest.pointerUpCoords,
  pointerCaptures: w.__playTest.pointerCaptures,
  pointerCaptureErrors: w.__playTest.pointerCaptureErrors,
  lastPointerMove: w.__playTest.lastPointerMove,
  mouseDowns: w.__playTest.mouseDowns,
  mouseUps: w.__playTest.mouseUps,
  clicks: w.__playTest.clicks,
  keyDowns: w.__playTest.keyDowns,
  keyUps: w.__playTest.keyUps,
  activeKeys: Object.keys(w.__playTest.activeKeys),
  lastKeyDown: w.__playTest.lastKeyDown,
  lastKeyUp: w.__playTest.lastKeyUp
})`);

async function waitForFile(dir, name, timeout = 15000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const names = await readdir(dir).catch(() => []);
    if (names.includes(name)) return join(dir, name);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`download did not appear: ${name}`);
}

async function freshDownloadDir(label) {
  const dir = join(scratch, `downloads-${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  await cdp.setDownloadPath(dir);
  return dir;
}

before(async () => {
  if (SKIP) return;
  bucket = new FakeBucket();
  server = createServer(async (request, response) => {
    try {
      if (request.url === '/pending-image') {
        await blockedImage;
        response.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const headers = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
      }
      const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Buffer.concat(chunks);
      const incoming = new Request(`http://127.0.0.1:${port}${request.url}`, {
        method: request.method,
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      const answer = await handle(incoming, { BUCKET: bucket.binding });
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      if (answer.body) response.end(Buffer.from(await answer.arrayBuffer()));
      else response.end();
    } catch (error) {
      response.writeHead(500, { 'content-type': 'text/plain' });
      response.end(String(error?.stack || error));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  chrome = await launchChrome();
  cdp = chrome.cdp;
});

after(async () => {
  if (chrome) await chrome.close();
  if (server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
});

test('the clock waits, steps exactly, and sends two fingers then leaves one down', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('main', { readyAfterMs: 500 });
  await readyPanel(folder.panelUrl);

  const beforeIdle = await frameState();
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const afterIdle = await frameState();
  for (const key of ['frames', 'timerTicks', 'intervalTicks', 'date', 'newDate', 'perf', 'stamp']) {
    assert.equal(afterIdle[key], beforeIdle[key], `${key} advanced during real waiting`);
  }

  const beforeWait = await frameState();
  const wait = await send('기다리기 1초');
  assert.equal(wait.ok, true, wait.error);
  const afterWait = await frameState();
  assert.equal(afterWait.frames - beforeWait.frames, 60);
  assert.equal(afterWait.date - beforeWait.date, 1000);
  assert.equal(afterWait.newDate - beforeWait.newDate, 1000);
  assert.ok(Math.abs(afterWait.perf - beforeWait.perf - 1000) < 0.001, `${afterWait.perf - beforeWait.perf}`);
  assert.equal(await inFrame(`w.document.getElementById('tone').muted`), true);
  assert.ok(Math.abs(afterWait.stamp - beforeWait.perf - 1000) < 0.001, `${afterWait.stamp - beforeWait.perf}`);
  const dateSubclass = await inFrame(`(() => {
    class Stamp extends w.Date { stamp() { return this.getTime(); } }
    const value = new Stamp();
    return { isDate: value instanceof w.Date, hasStamp: typeof value.stamp === 'function', near: Math.abs(value.stamp() - w.Date.now()) <= 1 };
  })()`);
  assert.deepEqual(dateSubclass, { isDate: true, hasStamp: true, near: true });
  assert.ok(afterWait.timerTicks > beforeWait.timerTicks, 'setTimeout did not advance in step mode');
  assert.equal(wait.line.split('\t').length, 7);
  assert.match(wait.line, /^1\t기다리기 1초\t1\.000\t/);
  assert.match(wait.line, /게임 단어/);
  const panelText = await cdp.evaluate(`document.getElementById('panel').innerText`);
  assert.match(panelText, /멈춤 · 게임 시간 1\.0초 · 동작 1번/);
  const visible = await cdp.evaluate(`document.getElementById('visible-text').textContent`);
  assert.match(visible, /보이는 글/);
  assert.match(visible, /게임 단어/);
  const sources = await cdp.evaluate(`({
    before: document.querySelector('#frame-before .shot-img').src,
    after: document.querySelector('#frame-after .shot-img').src
  })`);
  assert.match(sources.before, /^data:image\/png;base64,/);
  assert.match(sources.after, /^data:image\/png;base64,/);

  const beforeCombo = await frameState();
  const combo = await send('가속 0.5초 + 핸들 왼쪽 90도');
  assert.equal(combo.ok, true, combo.error);
  const afterCombo = await frameState();
  assert.equal(afterCombo.pointerDowns - beforeCombo.pointerDowns, 2);
  assert.equal(afterCombo.pointerUps - beforeCombo.pointerUps, 1);
  assert.ok(afterCombo.pointerActiveMax >= 2, `max active pointers ${afterCombo.pointerActiveMax}`);
  assert.equal(afterCombo.pointerActive, 1, 'one finger stays down after the action');
  assert.ok(afterCombo.touchActiveMax >= 2, `max touches ${afterCombo.touchActiveMax}`);
  assert.ok(afterCombo.maxTouchesSeen >= 2);
  const downStamps = afterCombo.pointerDownStamps.slice(-2);
  assert.equal(downStamps[0], downStamps[1], 'two fingers go down at the same step');
  const downCoords = afterCombo.pointerDownCoords.slice(-2);
  const wheelStart = downCoords[1];
  assert.ok(downCoords.every(([x, y]) => x >= 0 && x <= 160 && y >= 0 && y <= 90), JSON.stringify(downCoords));
  assert.equal(downCoords[0][0], 120);
  assert.ok(Math.abs(downCoords[1][0] - 53.5) < 1);
  assert.equal(afterCombo.pointerCaptureErrors, 0);
  assert.ok(afterCombo.pointerCaptures > beforeCombo.pointerCaptures);
  const downEventStamps = afterCombo.pointerDownEventStamps.slice(-2);
  assert.equal(downEventStamps[0], downEventStamps[1], 'two fingers share the virtual down time');
  assert.ok(afterCombo.pointerMoves > beforeCombo.pointerMoves, 'wheel turn did not move along the arc');

  const beforeKey = await frameState();
  const key = await send('키 W 0.5초');
  assert.equal(key.ok, true, key.error);
  const afterKey = await frameState();
  assert.equal(afterKey.keyDowns - beforeKey.keyDowns, 1);
  assert.equal(afterKey.keyUps - beforeKey.keyUps, 1);
  assert.deepEqual(afterKey.activeKeys, []);
  assert.equal(afterKey.lastKeyDown.key, 'w');
  assert.equal(afterKey.lastKeyDown.code, 'KeyW');
  assert.equal(afterKey.lastKeyDown.keyCode, 87);
  assert.ok(Math.abs(afterKey.lastKeyUp.eventStamp - afterKey.lastKeyDown.eventStamp - 500) < 0.001, 'keyup timeStamp is the end of the hold');

  const beforeDrag = await frameState();
  const drag = await send('끌기 20,30에서 100,60 0.5초');
  assert.equal(drag.ok, true, drag.error);
  const afterDrag = await frameState();
  assert.equal(afterDrag.pointerDowns - beforeDrag.pointerDowns, 1);
  assert.ok(afterDrag.pointerMoves > beforeDrag.pointerMoves);
  assert.deepEqual(afterDrag.lastPointerMove, [100, 60]);
  assert.deepEqual(afterDrag.pointerUpCoords.at(-1), [100, 60]);
  assert.ok(Math.abs(afterDrag.pointerUpEventStamps.at(-1) - afterDrag.pointerDownEventStamps.at(-1) - 500) < 0.001, 'drag timeStamps span the hold');
  assert.equal(afterDrag.pointerActive, 1, 'the held wheel stays down until its release');

  const beforePress = await frameState();
  const press = await send('누르기 20,30 0.3초');
  assert.equal(press.ok, true, press.error);
  const afterPress = await frameState();
  assert.ok(Math.abs(afterPress.pointerDownEventStamps.at(-1) - beforePress.perf) < 0.001, 'pointerdown starts on the frozen clock');
  assert.ok(Math.abs(afterPress.pointerUpEventStamps.at(-1) - afterPress.pointerDownEventStamps.at(-1) - 300) < 0.001, 'pointerup is 0.3 s after pointerdown');

  const release = await send('핸들 놓기');
  assert.equal(release.ok, true, release.error);
  const afterRelease = await frameState();
  assert.equal(afterRelease.pointerActive, 0);
  assert.equal(afterRelease.pointerUps - beforeDrag.pointerUps, 3);
  const secondTurn = await send('핸들 왼쪽 90도');
  assert.equal(secondTurn.ok, true, secondTurn.error);
  const afterSecondTurn = await frameState();
  const secondWheelDown = afterSecondTurn.pointerDownCoords.at(-1);
  assert.ok(Math.abs(secondWheelDown[0] - wheelStart[0]) < 0.001 && Math.abs(secondWheelDown[1] - wheelStart[1]) < 0.001, 'a released wheel starts from its start angle again');
});

test('the stop button stops a running clock', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('manual', { readyAfterMs: 60000 });
  await cdp.navigate(folder.panelUrl);
  await waitInPage(`Boolean(document.querySelector('iframe') && document.querySelector('iframe').contentWindow && document.querySelector('iframe').contentWindow.__playTest && document.getElementById('status').textContent.startsWith('게임을 불러오는 중'))`);
  await cdp.evaluate(`document.getElementById('freeze').click()`);
  await waitInPage(`document.getElementById('status').textContent.startsWith('멈춤')`);
  const before = await frameState();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const after = await frameState();
  assert.equal(after.frames, before.frames);
  assert.equal(after.date, before.date);
  assert.equal(after.perf, before.perf);
});

test('an unknown word, an over-long action and too many parts leave time still', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('refusals', { readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const before = await frameState();
  const plain = await cdp.evaluate(`document.getElementById('status').textContent`);

  const unknown = await send('없는말 1초');
  assert.equal(unknown.ok, false);
  for (const word of ['누르기', '끌기', '키', '기다리기', 'press', 'drag', 'key', 'wait', '가속', '핸들', '핸들 놓기']) {
    assert.ok(unknown.error.includes(word), `missing known word ${word}: ${unknown.error}`);
  }
  const tooLong = await send('기다리기 11초');
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /10초/);
  const tooMany = await send('기다리기 0.1초 + 기다리기 0.1초 + 기다리기 0.1초 + 기다리기 0.1초 + 기다리기 0.1초 + 기다리기 0.1초');
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /5개/);
  const after = await frameState();
  assert.equal(after.frames, before.frames);
  assert.equal(after.date, before.date);
  assert.equal(after.perf, before.perf);
  assert.equal(await cdp.evaluate(`document.getElementById('status').textContent`), plain);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#history li').length`), 0);

  const submitted = await cdp.evaluate(`(async () => {
    const input = document.getElementById('action-input');
    input.value = '기다리기 0.1초';
    document.getElementById('action-form').requestSubmit();
    const started = performance.now();
    while (performance.now() - started < 5000) {
      if (document.querySelectorAll('#history li').length === 1) return document.getElementById('action-input').value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('form action did not record');
  })()`);
  assert.equal(submitted, '');
  const button = await cdp.evaluate(`(async () => {
    const target = [...document.querySelectorAll('#buttons button')].find((button) => button.textContent === '가속 0.5초');
    target.click();
    const started = performance.now();
    while (performance.now() - started < 5000) {
      if (document.querySelectorAll('#history li').length === 2) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('button action did not record');
  })()`);
  assert.equal(button, true);
});

test('WebGL pictures are taken in the frame task and a lost context shows the notice', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('webgl', { webgl: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const action = await send('기다리기 0.5초');
  assert.equal(action.ok, true, action.error);
  const picture = await cdp.evaluate(`(async () => {
    const img = document.querySelector('#frame-after .shot-img');
    const src = img.src;
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const colors = new Set();
    let opaque = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0) opaque += 1;
      if (colors.size < 12) colors.add(data[i] + ',' + data[i + 1] + ',' + data[i + 2] + ',' + data[i + 3]);
    }
    return { width: image.naturalWidth, height: image.naturalHeight, opaque, colors: colors.size, source: src.slice(0, 22) };
  })()`);
  assert.equal(picture.width, 160);
  assert.equal(picture.height, 90);
  assert.ok(picture.opaque > 0);
  assert.ok(picture.colors >= 2, `colors ${picture.colors}`);
  assert.equal(picture.source, 'data:image/png;base64,');

  await inFrame(`w.__playTest.lose()`);
  await waitInPage(`document.getElementById('status').textContent === '화면이 사라짐'`, 10000);
  assert.equal(await cdp.evaluate(`document.getElementById('status').textContent`), '화면이 사라짐');
  assert.match(await cdp.evaluate(`document.getElementById('loss-info').textContent`), /동작 1번 · 로딩 후 .*초/);
  const stopped = await frameState();
  const lostAction = await send('기다리기 0.5초');
  assert.equal(lostAction.ok, false);
  assert.match(lostAction.error, /화면이 사라짐/);
  const afterLost = await frameState();
  assert.equal(afterLost.frames, stopped.frames);
  const lostDir = await freshDownloadDir('lost');
  await cdp.evaluate(`document.getElementById('download-text').click()`);
  const lostPath = await waitForFile(lostDir, 'playroom-record.txt');
  const lostRecord = await readFile(lostPath, 'utf8');
  assert.match(lostRecord, /화면이 사라짐\t동작 1번\t로딩 후/);
});

test('a flat picture after a shown one keeps that action and stops further ones', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('flat', { readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  assert.equal((await send('기다리기 0.5초')).ok, true);
  await inFrame(`w.__playTest.makeFlat()`);
  const result = await send('기다리기 0.1초');
  assert.equal(result.ok, true, result.error);
  assert.match(result.line, /^2\t기다리기 0\.1초\t/);
  assert.equal(await cdp.evaluate(`document.getElementById('status').textContent`), '화면이 사라짐');
  assert.match(await cdp.evaluate(`document.getElementById('loss-info').textContent`), /동작 2번 · 로딩 후/);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#history li').length`), 2);
  const dir = await freshDownloadDir('flat');
  await cdp.evaluate(`document.getElementById('download-text').click()`);
  const path = await waitForFile(dir, 'playroom-record.txt');
  const text = await readFile(path, 'utf8');
  assert.match(text, /^2\t기다리기 0\.1초\t/m);
  assert.match(text, /화면이 사라짐\t동작 2번\t로딩 후/);
  const stopped = await frameState();
  const refused = await send('기다리기 0.5초');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /화면이 사라짐/);
  const afterRefused = await frameState();
  assert.equal(afterRefused.frames, stopped.frames);
});

test('records download offline with pictures and one line per action', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('records', { readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  assert.equal((await send('기다리기 0.5초')).ok, true);
  assert.equal((await send('가속 0.5초')).ok, true);
  await cdp.evaluate(`(() => {
    const memo = document.querySelector('input[aria-label="동작 1 메모"]');
    memo.value = 'first memo';
    memo.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  const htmlDir = await freshDownloadDir('html');
  await cdp.evaluate(`document.getElementById('download-html').click()`);
  const htmlPath = await waitForFile(htmlDir, 'playroom-record.html');
  const html = await readFile(htmlPath, 'utf8');
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<h1>단계 놀이<\/h1>/);
  assert.match(html, /폴더 날짜: 만든 /);
  assert.match(html, /크기: /);
  assert.match(html, /브라우저: /);
  assert.match(html, /이 플레이는 동작과 동작 사이에 시간이 멈춰 있었습니다\./);
  assert.match(html, /data:image\/png;base64,/);
  assert.equal((html.match(/<article>/g) || []).length, 2);

  const textDir = await freshDownloadDir('text');
  await cdp.evaluate(`document.getElementById('download-text').click()`);
  const textPath = await waitForFile(textDir, 'playroom-record.txt');
  const text = await readFile(textPath, 'utf8');
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 7);
  assert.match(lines[0], /^제목: 단계 놀이$/);
  assert.match(lines[1], /^폴더 날짜: /);
  assert.match(lines[2], /^크기: /);
  assert.match(lines[3], /^브라우저: /);
  assert.equal(lines[4], '이 플레이는 동작과 동작 사이에 시간이 멈춰 있었습니다.');
  assert.match(lines[5], /^1\t기다리기 0\.5초\t0\.500\t/);
  assert.match(lines[5], /\t바뀜\tfirst memo$/);
  assert.match(lines[6], /^2\t가속 0\.5초\t1\.017\t/);

  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  await cdp.navigate(`file://${htmlPath}`);
  const offline = await cdp.evaluate(`(() => ({
    title: document.title,
    images: document.images.length,
    loaded: [...document.images].every((img) => img.complete && img.naturalWidth > 0),
    embedded: [...document.images].every((img) => img.src.startsWith('data:image/png;base64,'))
  }))()`);
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  assert.equal(offline.title, '단계 놀이');
  assert.equal(offline.images, 4);
  assert.equal(offline.loaded, true);
  assert.equal(offline.embedded, true);
});

test('restart keeps the old record for download and clears the current one', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('restart', { readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  assert.equal((await send('기다리기 0.5초')).ok, true);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#history li').length`), 1);
  await cdp.evaluate(`document.getElementById('restart').click()`);
  await waitInPage(`(() => {
    const frame = document.querySelector('iframe');
    return Boolean(frame && frame.contentWindow && frame.contentWindow.__playTest && document.getElementById('status').textContent.startsWith('멈춤'));
  })()`);
  const summary = await cdp.evaluate(`({
    history: document.querySelectorAll('#history li').length,
    status: document.getElementById('status').textContent,
    archiveHidden: document.getElementById('archive-section').hidden,
    archiveButtons: [...document.querySelectorAll('#archive-section button')].map((button) => button.getAttribute('aria-label')),
    archivedHtmlButton: [...document.querySelectorAll('#archive-section button')].map((button) => button.getAttribute('aria-label'))
  })`);
  assert.equal(summary.history, 0);
  assert.match(summary.status, /동작 0번/);
  assert.equal(summary.archiveHidden, false);
  assert.ok(summary.archiveButtons.some((name) => name && name.includes('이전 기록 1 기록 받기')));
  assert.ok(summary.archivedHtmlButton.some((name) => name && name.includes('이전 기록 1 글 기록 받기')));

  const dir = await freshDownloadDir('archive');
  await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('#archive-section button')].find((item) => item.textContent === '글 기록 받기');
    button.click();
  })()`);
  const path = await waitForFile(dir, 'playroom-record.txt');
  const text = await readFile(path, 'utf8');
  assert.match(text, /기다리기 0\.5초/);
});

test('step-mode saves stay apart from normal-page saves in both directions', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('storage', { storage: true, readyAfterMs: 400 });
  await cdp.navigate(folder.normalUrl);
  await waitInPage(`(async () => {
    const test = window.__playTest;
    if (!test || !test.readStores) return false;
    try {
      const stores = await test.readStores();
      return stores.local === 'normal' && stores.idb === 'normal';
    } catch (e) { return false; }
  })()`);

  await readyPanel(folder.panelUrl);
  await waitInPage(`(async () => {
    const w = document.querySelector('iframe').contentWindow;
    if (!w || !w.__playTest || !w.__playTest.readStores) return false;
    try {
      const stores = await w.__playTest.readStores();
      return stores.local === 'step' && stores.idb === 'step';
    } catch (e) { return false; }
  })()`);

  const panelNative = await cdp.evaluate(`({
    normalLocal: localStorage.getItem('probe'),
    stepLocal: localStorage.getItem('~step:probe')
  })`);
  assert.equal(panelNative.normalLocal, 'normal');
  assert.equal(panelNative.stepLocal, 'step');
  assert.equal(await inFrame(`w.localStorage.getItem('probe')`), 'step');
  const inherited = await inFrame(`(() => {
    try {
      return {
        hasProbe: w.localStorage.hasOwnProperty('probe'),
        hasMissing: w.localStorage.hasOwnProperty('missing'),
        toStringType: typeof w.localStorage.toString,
        text: String(w.localStorage)
      };
    } catch (error) {
      return { error: error.message };
    }
  })()`);
  assert.equal(inherited.error, undefined, inherited.error);
  assert.equal(inherited.hasProbe, true);
  assert.equal(inherited.hasMissing, false);
  assert.equal(inherited.toStringType, 'function');
  assert.equal(typeof inherited.text, 'string');

  const frameAssign = await inFrame(`(() => {
    w.localStorage.assigned = 'direct';
    return w.localStorage.assigned;
  })()`);
  assert.equal(frameAssign, 'direct');
  assert.equal(await cdp.evaluate(`localStorage.getItem('~step:assigned')`), 'direct');

  let rawIdb = null;
  for (let tries = 0; tries < 40; tries += 1) {
    rawIdb = await cdp.evaluate(`(async () => {
      function readRaw(name) {
        return new Promise((resolve) => {
          const request = indexedDB.open(name);
          request.onerror = () => resolve(null);
          request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('kv')) { resolve(null); return; }
            const get = db.transaction('kv', 'readonly').objectStore('kv').get('value');
            get.onsuccess = () => resolve(get.result ?? null);
            get.onerror = () => resolve(null);
          };
        });
      }
      return { normal: await readRaw('probe'), step: await readRaw('~step:probe') };
    })()`);
    if (rawIdb && rawIdb.normal === 'normal' && rawIdb.step === 'step') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(rawIdb.normal, 'normal');
  assert.equal(rawIdb.step, 'step');

  await cdp.navigate(folder.normalUrl);
  await waitInPage(`(async () => {
    const test = window.__playTest;
    if (!test || !test.readStores) return false;
    try {
      const stores = await test.readStores();
      return stores.local === 'normal' && stores.idb === 'normal';
    } catch (e) { return false; }
  })()`);
  const normalStores = await cdp.evaluate(`window.__playTest.readStores()`);
  assert.deepEqual(normalStores, { local: 'normal', idb: 'normal' });
});

test('missing WebGL at the start shows a plain notice instead of an empty game', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('nowebgl', { readyAfterMs: 400 });
  const added = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (/webgl/i.test(String(type))) return null;
        return original.call(this, type, ...args);
      };
    })();`,
  });
  try {
    await cdp.navigate(folder.panelUrl);
    await waitInPage(`document.getElementById('webgl-missing').hidden === false`);
    const text = await cdp.evaluate(`({
      notice: document.getElementById('webgl-missing').textContent,
      status: document.getElementById('status').textContent,
      hiddenGame: document.getElementById('game-wrap').hidden
    })`);
    assert.match(text.notice, /WebGL을 쓸 수 없어요/);
    assert.match(text.status, /WebGL을 쓸 수 없어요/);
    assert.equal(text.hiddenGame, true);
    const result = await send('기다리기 1초');
    assert.equal(result.ok, false);
    assert.match(result.error, /WebGL/);
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: added.identifier });
  }
});

test('a loop awaiting requestAnimationFrame advances once per step', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('promise-loop', { promiseLoop: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const before = await frameState();
  const wait = await send('기다리기 1초');
  assert.equal(wait.ok, true, wait.error);
  const after = await frameState();
  assert.equal(after.frames - before.frames, 60);
  assert.ok(Math.abs(after.perf - before.perf - 1000) < 0.001);
  assert.match(wait.line, /\t바뀜\t/);
});

test('a WebGL canvas that stops redrawing keeps its picture and does not look lost', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('webgl-on-demand', { webgl: true, drawOnce: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const before = await imageStats('#frame-before .shot-img');
  assert.equal(before.width, 160);
  assert.equal(before.height, 90);
  assert.ok(before.opaque > 0 && before.colors >= 2, JSON.stringify(before));
  const wait = await send('기다리기 0.5초');
  assert.equal(wait.ok, true, wait.error);
  assert.doesNotMatch(await cdp.evaluate(`document.getElementById('status').textContent`), /화면이 사라짐/);
  assert.match(await cdp.evaluate(`document.getElementById('status').textContent`), /^멈춤/);
  const after = await imageStats('#frame-after .shot-img');
  assert.ok(after.opaque > 0 && after.colors >= 2, JSON.stringify(after));
});

test('the iframe starts at the chosen 390x844 viewport for responsive pages', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('responsive', { responsive: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const size = await inFrame(`(() => {
    const canvas = w.document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    return { innerW: w.innerWidth, innerH: w.innerHeight, canvasW: canvas.width, canvasH: canvas.height, rectW: rect.width, rectH: rect.height };
  })()`);
  assert.deepEqual(size, { innerW: 390, innerH: 844, canvasW: 390, canvasH: 844, rectW: 390, rectH: 844 });
  const style = await cdp.evaluate(`(() => {
    const frame = document.getElementById('game');
    return { width: frame.style.width, height: frame.style.height };
  })()`);
  assert.equal(style.width, '390px');
  assert.equal(style.height, '844px');
});

for (const configured of [true, false]) {
  test(`landscape from the first script via ${configured ? 'config' : 'button'}`, { skip: SKIP }, async () => {
    const folder = await uploadPlayFolder('viewport', {
      responsive: true, readyAfterMs: 150,
    }, configured ? '844x390' : undefined);
    await readyPanel(folder.panelUrl);
    async function checkViewport(width, height) {
      // The fixture copies innerWidth and innerHeight to its canvas once during startup.
      assert.deepEqual(await inFrame(`[w.innerWidth, w.innerHeight, w.document.querySelector('canvas').width,
        w.document.querySelector('canvas').height]`), [width, height, width, height]);
      const action = await send('wait 0.1s');
      assert.ok(action.ok, action.error);
      const layout = await cdp.evaluate(`(async () => {
        const game = document.getElementById('game').getBoundingClientRect();
        const panel = document.getElementById('panel').getBoundingClientRect();
        const shots = [...document.querySelectorAll('#shots img')];
        await Promise.all(shots.map(img => img.decode()));
        return {
          panel: panel.width,
          clear: panel.top >= game.bottom || panel.left >= game.right,
          pictures: shots.map(img => {
            const frame = img.closest('.framed');
            const box = img.getBoundingClientRect();
            const edges = [...frame.querySelectorAll('.marks')];
            return {
              original: [img.naturalWidth, img.naturalHeight],
              scaled: [box.width, box.height],
              inside: [img, ...frame.querySelectorAll('.marks span')].every(element => {
                const rect = element.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0 && rect.left >= panel.left && rect.right <= panel.right;
              }),
              marks: edges.map(edge => [...edge.children].map(mark => Number(mark.textContent)))
            };
          })
        };
      })()`);
      assert.equal(layout.panel, 390);
      assert.ok(layout.clear);
      assert.equal(layout.pictures.length, 2);
      const marks = length => [0, Math.round(length / 4), length / 2, Math.round(3 * length / 4), length];
      for (const picture of layout.pictures) {
        assert.deepEqual(picture.original, [width, height]);
        assert.ok(picture.inside, JSON.stringify(picture));
        const [shownWidth, shownHeight] = picture.scaled;
        assert.equal(shownWidth, 390 - 2 * 8 - 2 * 14); // panel padding and side marks
        assert.ok(Math.abs(shownHeight - shownWidth * height / width) < 1);
        assert.deepEqual(picture.marks, [marks(width), marks(height), marks(height), marks(width)]);
      }
    }
    async function choose(size) {
      await cdp.evaluate(`document.querySelector('button[data-size="${size}"]').click()`);
      await waitForFrozenGame();
      assert.equal(await cdp.evaluate("document.querySelectorAll('#history li').length"), 0);
    }
    if (!configured) {
      await checkViewport(390, 844);
      await choose('844x390');
    }
    await checkViewport(844, 390);
    await choose('390x844');
    await checkViewport(390, 844);
  });
}

test('a game drawn from timers without requestAnimationFrame still freezes and keeps its picture', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('no-raf', { noRaf: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const before = await imageStats('#frame-before .shot-img');
  assert.ok(before.opaque > 0 && before.colors >= 2, JSON.stringify(before));
  const wait = await send('기다리기 0.5초');
  assert.equal(wait.ok, true, wait.error);
  assert.match(wait.line, /\t바뀜\t/);
  const after = await imageStats('#frame-after .shot-img');
  assert.ok(after.opaque > 0 && after.colors >= 2, JSON.stringify(after));
});

test('cancelled touch events suppress compatibility mouse events and click', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('cancel-touch', { preventTouch: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const before = await frameState();
  const press = await send('누르기 20,20 0.3초');
  assert.equal(press.ok, true, press.error);
  const after = await frameState();
  assert.equal(after.pointerDowns - before.pointerDowns, 1);
  assert.equal(after.touchStarts - before.touchStarts, 1);
  assert.equal(after.mouseDowns, before.mouseDowns);
  assert.equal(after.mouseUps, before.mouseUps);
  assert.equal(after.clicks, before.clicks);
});

test('releasing a pointer or key is visible in the after picture', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('event-paint', { drawOnce: true, eventPaint: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const press = await send('누르기 20,30 0.3초');
  assert.equal(press.ok, true, press.error);
  assert.match(press.line, /\t바뀜\t/);
  const after = await imageStats('#frame-after .shot-img');
  assert.ok(after.opaque > 0 && after.colors >= 2);
});

test('a large HTML record shrinks the older pictures first without dropping them', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('big-record', { bigCanvas: true, drawOnce: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  for (let index = 0; index < 12; index += 1) {
    const action = await send('기다리기 0.1초');
    assert.equal(action.ok, true, action.error);
  }
  const dir = await freshDownloadDir('big');
  await cdp.evaluate(`document.getElementById('download-html').click()`);
  const path = await waitForFile(dir, 'playroom-record.html', 30000);
  const html = await readFile(path, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  assert.ok(bytes <= 20_000_000, `record bytes ${bytes}`);
  const widths = html
    .split('<article>')
    .slice(1)
    .map((block) => Number((/<img [^>]*width="(\d+)"/.exec(block) || [])[1]));
  assert.equal(widths.length, 12);
  assert.ok(widths[0] > 100, JSON.stringify(widths));
  assert.ok(widths.every((width) => width > 100 && width <= 500), JSON.stringify(widths));
  assert.ok(widths.some((width) => width < 500), JSON.stringify(widths));
});

test('held input is polled on every step and one-step holds are seen', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('held-frames', { readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const beforeKey = await frameState();
  const key = await send('키 W 0.5초');
  assert.equal(key.ok, true, key.error);
  const afterKey = await frameState();
  assert.equal(afterKey.keyFrames - beforeKey.keyFrames, 30);

  const beforePress = await frameState();
  const press = await send('누르기 20,20 0.016초');
  assert.equal(press.ok, true, press.error);
  const afterPress = await frameState();
  assert.equal(afterPress.pointerFrames - beforePress.pointerFrames, 1);
  assert.equal(afterPress.lastUpCapture, true);
  assert.equal(afterPress.bodyUpCapture, false);

  const beforeDrag = await frameState();
  const drag = await send('끌기 20,20에서 60,40 0.5초');
  assert.equal(drag.ok, true, drag.error);
  const afterDrag = await frameState();
  assert.equal(afterDrag.pointerFrames - beforeDrag.pointerFrames, 30);
});

test('cancelling pointerdown suppresses mouse events but still sends click', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('cancel-pointer', { preventPointer: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const before = await frameState();
  const press = await send('누르기 20,20 0.3초');
  assert.equal(press.ok, true, press.error);
  const after = await frameState();
  assert.equal(after.pointerDowns - before.pointerDowns, 1);
  assert.equal(after.mouseDowns, before.mouseDowns);
  assert.equal(after.mouseUps, before.mouseUps);
  assert.equal(after.clicks - before.clicks, 1);
});

async function openAnimatedLoader() {
  const folder = await uploadPlayFolder('animated', { readyAfterMs: 1000 });
  bucket.set(fileKey(folder.id, 'index.html'), `<!doctype html>
    <style>body { margin: 0 }</style>
    <div>Loading</div>
    <canvas width="40" height="20"></canvas>
    <canvas hidden width="600" height="300"></canvas>
    <canvas width="300" height="150"></canvas>
    <script>
      const bar = document.querySelector('div');
      const [small, hidden, game] = document.querySelectorAll('canvas');
      small.getContext('2d').fillRect(0, 0, 5, 5);
      hidden.getContext('2d').fillRect(0, 0, 5, 5);
      const gl = game.getContext('webgl');
      window.samples = [];
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
        if (source === game) window.samples.push(performance.now());
        return draw.call(this, source, ...args);
      };
      window.framesSeen = 0;
      window.onload = () => {
        window.started = performance.now();
        requestAnimationFrame(function animate(now) {
          window.framesSeen++;
          bar.style.width = (now - started) / 80 + '%';
          if (now - started < 8000) {
            requestAnimationFrame(animate);
            return;
          }
          bar.remove();
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(10, 10, 20, 20);
          gl.clearColor(0, 1, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          game.addEventListener('pointerdown', () => {
            window.pressedAt = performance.now() - started;
            gl.clearColor(1, 0, 0, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
          });
        });
      };
    </script>`);
  await cdp.navigate(folder.panelUrl);
  await waitInPage("document.querySelector('iframe').contentWindow.framesSeen > 0");
}

test('an action at one second waits for the WebGL picture and the countdown', { skip: SKIP }, async () => {
  await openAnimatedLoader();
  await waitInPage(`(() => {
    const w = document.querySelector('iframe').contentWindow;
    return w.performance.now() - w.started >= 1000;
  })()`);
  const status = await cdp.evaluate("document.getElementById('status').textContent");
  const action = await send('press 20,20 0.016s');
  const elapsed = await inFrame('w.performance.now() - w.started');
  assert.ok(elapsed >= 9000 && elapsed <= 11000, `stopped at ${elapsed} ms`);
  assert.match(status, /^게임을 불러오는 중 · [1-9]\d*.*초/);
  assert.ok(action.ok, action.error);
  assert.ok(await inFrame('w.pressedAt >= 9000 && w.pressedAt <= 11000'));
  assert.match(action.line, /바뀜/);
  const samples = await inFrame('w.samples.filter(time => time >= w.started && time - w.started < 8000)');
  assert.ok(samples.length > 0 && samples.length <= 32, `sampled ${samples.length} times`);
});

test('manual freeze stops the animated loader immediately', { skip: SKIP }, async () => {
  await openAnimatedLoader();
  await cdp.evaluate("document.getElementById('freeze').click()");
  await waitInPage("document.getElementById('status').textContent.startsWith('멈춤')", 1000);
  const frames = await inFrame('w.framesSeen');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(await inFrame('w.framesSeen'), frames);
  assert.equal(await inFrame('w.document.querySelector("div").textContent'), 'Loading');
});

test('a slow loading game is not frozen before its first frame', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('late-start', { lateStartMs: 700, readyAfterMs: 300 });
  await readyPanel(folder.panelUrl);
  const state = await frameState();
  assert.ok(state.frames > 0, `frames ${state.frames}`);
  const before = await imageStats('#frame-before .shot-img');
  assert.ok(before.opaque > 0 && before.colors >= 2, JSON.stringify(before));
});

test('an existing relative base href still loads the game from that base', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('base-href', { baseHref: 'Build/', readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const state = await inFrame(`({
    frames: w.__playTest.frames,
    baseURI: w.document.baseURI,
    scripts: [...w.document.scripts].map((script) => script.getAttribute('src')).filter(Boolean)
  })`);
  assert.ok(state.frames > 0);
  assert.equal(state.baseURI, `${base}/p/${folder.id}/Build/`);
  assert.deepEqual(state.scripts, ['game.js']);
});

test('restart rejects queued actions and readiness waiters from the old run', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('restart-queue', { readyAfterMs: 400 });
  await cdp.navigate(folder.panelUrl);
  const queued = await cdp.evaluate(`(async () => {
    const first = window.playroomPlay.send('기다리기 0.5초').then(() => ({ ok: true }), (error) => ({ ok: false, error: error.message }));
    const second = window.playroomPlay.send('가속 0.5초').then(() => ({ ok: true }), (error) => ({ ok: false, error: error.message }));
    document.getElementById('restart').click();
    return await Promise.all([first, second]);
  })()`);
  assert.ok(queued.every((outcome) => outcome.ok === false), JSON.stringify(queued));
  await waitInPage(`(() => {
    const frame = document.querySelector('iframe');
    return Boolean(frame && frame.contentWindow && frame.contentWindow.__playTest && document.getElementById('status').textContent.startsWith('멈춤'));
  })()`);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#history li').length`), 0);
  const fresh = await send('기다리기 0.1초');
  assert.equal(fresh.ok, true, fresh.error);
  assert.match(fresh.line, /^1\t기다리기 0\.1초\t/);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#history li').length`), 1);
});

test('a click handler picture is captured in the same action', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('click-paint', { drawOnce: true, eventPaint: true, clickPaintOnly: true, readyAfterMs: 400 });
  await readyPanel(folder.panelUrl);
  const press = await send('누르기 20,30 0.3초');
  assert.equal(press.ok, true, press.error);
  assert.match(press.line, /\t바뀜\t/);
  const after = await imageStats('#frame-after .shot-img');
  assert.ok(after.opaque > 0 && after.colors >= 2);
});

test('tracked audio contexts ignore resume calls', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('audio', { readyAfterMs: 400 });
  const added = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      class FakeAudioContext {
        constructor() { this.state = 'suspended'; }
        suspend() { this.state = 'suspended'; return Promise.resolve(); }
        resume() { this.state = 'running'; return Promise.resolve(); }
      }
      Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext });
    })();`,
  });
  try {
    await readyPanel(folder.panelUrl);
    const states = await inFrame(`(async () => {
      const context = new w.AudioContext();
      const before = context.state;
      await context.resume();
      return { before, after: context.state };
    })()`);
    assert.deepEqual(states, { before: 'suspended', after: 'suspended' });
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: added.identifier });
  }
});

for (const [words, steps] of [
  ['키 W 0.5초', 31],
  ['누르기 20,20 0.016초', 2],
  ['가속 0.5초 + 핸들 왼쪽 90도', 31],
]) {
  test(`each frame has its own step for ${words}`, { skip: SKIP }, async () => {
    const folder = await uploadPlayFolder(`steps-${steps}-${words.length}`, { readyAfterMs: 100 });
    await readyPanel(folder.panelUrl);
    await inFrame(`w.requestAnimationFrame(function sample(time) {
      (w.stamps ??= []).push(time);
      w.requestAnimationFrame(sample);
    })`);
    const before = await frameState();
    const action = await send(words);
    assert.ok(action.ok, action.error);
    const stamps = await inFrame('w.stamps');
    assert.equal(stamps.length, steps);
    assert.equal(new Set(stamps).size, steps);
    assert.ok(Math.abs(Number(action.line.split('\t')[2]) - steps / 60) <= 0.0005);
    for (const [index, stamp] of stamps.entries()) {
      assert.ok(Math.abs(stamp - before.perf - (index + 1) * 1000 / 60) < 0.001);
    }
  });
}

for (const words of [
  '키 W 0.5초 + 키 w 1초',
  '핸들 오른쪽 90도 + 핸들 놓기',
  '핸들 왼쪽 90도 + 핸들 오른쪽 45도',
  'edge 오른쪽 90도',
  'arc 오른쪽 180도',
  'retained 오른쪽 180도',
]) {
  test(`refusal leaves time and input untouched for ${words}`, { skip: SKIP }, async () => {
    const folder = await uploadPlayFolder('invalid-plan', { readyAfterMs: 100 });
    const key = fileKey(folder.id, 'playroom-play.json');
    const config = JSON.parse(bucket.objects.get(key));
    config.controls.edge = { wheel: { centre: { x: 1, y: 0.5 }, radius: 0.2, startAngle: 0 } };
    config.controls.arc = { wheel: { centre: { x: 0.95, y: 0.5 }, radius: 0.2, startAngle: -90 } };
    config.controls.retained = { wheel: { ...config.controls.arc.wheel, startAngle: -180 } };
    bucket.set(key, JSON.stringify(config));
    await readyPanel(folder.panelUrl);
    if (words.startsWith('retained')) assert.ok((await send('retained 오른쪽 90도')).ok);
    const before = await frameState();
    const result = await send(words);
    assert.equal(result.ok, false, words);
    assert.deepEqual(await frameState(), before);
    if (words.startsWith('retained')) {
      assert.ok((await send('retained 왼쪽 90도')).ok);
      const [x, y] = (await frameState()).lastPointerMove;
      assert.ok(Math.abs(x - 134) < 1 && Math.abs(y - 45) < 1);
    } else {
      const turn = await send('핸들 오른쪽 90도');
      assert.ok(turn.ok, turn.error);
      const [x, y] = (await frameState()).lastPointerMove;
      assert.ok(Math.abs(x - 40) < 1 && Math.abs(y - 81) < 1);
    }
  });
}

test('one step drains promises between frame callbacks and captures before posted tasks', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('frame-order', { readyAfterMs: 100, drawOnce: true });
  await readyPanel(folder.panelUrl);
  await inFrame(`(() => {
    const canvas = w.document.querySelector('canvas');
    const ctx = canvas.getContext('2d');
    const channel = new w.MessageChannel();
    w.order = [];
    channel.port1.onmessage = () => {
      w.order.push('task');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
    w.requestAnimationFrame(async () => {
      channel.port2.postMessage(null);
      for (let i = 0; i < 1000; i++) await Promise.resolve();
      w.order.push('promise');
    });
    w.requestAnimationFrame(async () => {
      w.order.push('second');
      await Promise.resolve();
      ctx.fillStyle = 'lime';
      ctx.fillRect(0, 0, 20, 20);
    });
  })()`);
  const action = await send('wait 0.016s');
  await waitInPage("document.querySelector('iframe').contentWindow.order.includes('task')");
  assert.deepEqual(await inFrame('w.order'), ['promise', 'second', 'task']);
  assert.ok(action.ok, action.error);
  assert.deepEqual(await cdp.evaluate(`(async () => {
    const img = document.querySelector('#frame-after img');
    await img.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img, 0, 0);
    return Array.from(ctx.getImageData(1, 1, 1, 1).data);
  })()`), [0, 255, 0, 255]);
});

test('a deep promise loop runs once per step', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('deep-loop', { readyAfterMs: 100 });
  await readyPanel(folder.panelUrl);
  await inFrame(`(() => {
    w.iterations = 0;
    w.lateFrames = 0;
    w.requestAnimationFrame(async function loop(stamp) {
      for (let i = 0; i < 1000; i++) await Promise.resolve();
      w.iterations++;
      if (w.performance.now() !== stamp) w.lateFrames++;
      w.requestAnimationFrame(loop);
    });
  })()`);
  assert.ok((await send('기다리기 1초')).ok);
  assert.equal(await inFrame('w.iterations'), 60);
  assert.equal(await inFrame('w.lateFrames'), 0);
});

test('restart replaces the game in browser history', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('history', { readyAfterMs: 100 });
  await cdp.navigate('about:blank');
  await readyPanel(folder.panelUrl);
  const length = await cdp.evaluate('history.length');
  await cdp.evaluate("document.getElementById('restart').click()");
  await waitForFrozenGame();
  assert.equal(await cdp.evaluate('history.length'), length);
  const back = cdp.once('Page.frameNavigated');
  await cdp.evaluate('setTimeout(() => history.back(), 0)');
  assert.equal((await back).frame.url, 'about:blank');
});

test('an oversized HTML record shows an error instead of downloading', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('large-text', { readyAfterMs: 100 });
  await readyPanel(folder.panelUrl);
  assert.ok((await send('기다리기 0.1초')).ok);
  await cdp.evaluate(`(() => {
    const memo = document.querySelector('input[aria-label="동작 1 메모"]');
    memo.value = 'x'.repeat(21000000);
    memo.dispatchEvent(new Event('input'));
    HTMLAnchorElement.prototype.click = () => { window.downloaded = true; };
    document.getElementById('download-html').click();
  })()`);
  await waitInPage("window.downloaded || document.getElementById('error').textContent");
  assert.equal(await cdp.evaluate('Boolean(window.downloaded)'), false);
  assert.match(await cdp.evaluate("document.getElementById('error').textContent"), /20 ?MB/);
});

test('failed Chrome startup removes its profile', { skip: SKIP }, async () => {
  const dir = await mkdtemp(join(scratch, 'startup-'));
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { launchChrome } from '${new URL('./browser.mjs', import.meta.url).href}';
    await assert.rejects(launchChrome({ extraArgs: ['--version'] }));
  `], { env: { TMPDIR: dir, CHROME: chromePath() } });
  assert.deepEqual((await readdir(dir)).filter((name) => name.startsWith('playroom-chrome-')), []);
});

test('closed Chrome connections reject commands', { skip: SKIP, timeout: 5000 }, async () => {
  const browser = await launchChrome();
  await browser.close();
  await assert.rejects(browser.cdp.send('Page.enable'), /closed/i);
});

test('manual freeze before canvas creation allows waiting for the canvas and then pressing it', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('delayed-canvas', { readyAfterMs: 1000 });
  const gate = Promise.withResolvers();
  blockedImage = gate.promise;
  bucket.set(fileKey(folder.id, 'index.html'), `<!doctype html>
    <img src="/pending-image">
    <script>
      document.addEventListener('DOMContentLoaded', () => {
        setTimeout(() => {
          const canvas = document.body.appendChild(document.createElement('canvas'));
          canvas.getContext('2d').fillRect(0, 0, 20, 20);
          canvas.addEventListener('pointerdown', () => window.pressed = true);
        }, 1000);
      });
    </script>`);
  try {
    await cdp.send('Page.navigate', { url: folder.panelUrl });
    await waitInPage("document.querySelector('iframe').contentDocument.readyState === 'interactive'");
    await cdp.evaluate("document.getElementById('freeze').click()");
    await waitInPage("document.getElementById('status').textContent.startsWith('멈춤')", 1000);
    assert.equal(await inFrame("w.document.querySelector('canvas') === null"), true);
    const mixed = await send('wait 1s + press 10,10 0.016s');
    assert.equal(mixed.ok, false);
    assert.match(mixed.error, /그림 크기/);
    const wait = await send('wait 1s');
    assert.ok(wait.ok, wait.error);
    assert.equal(await inFrame("w.document.readyState"), 'interactive');
    assert.equal(await inFrame("w.document.querySelector('canvas').width"), 300);
    const press = await send('press 10,10 0.016s');
    assert.ok(press.ok, press.error);
    assert.equal(await inFrame('w.pressed'), true);
  } finally {
    gate.resolve();
  }
});

test('manual freeze stops a blank canvas created after DOMContentLoaded while load is blocked', { skip: SKIP }, async () => {
  const folder = await uploadPlayFolder('late-canvas', { readyAfterMs: 1000 });
  const gate = Promise.withResolvers();
  blockedImage = gate.promise;
  bucket.set(fileKey(folder.id, 'index.html'), `<!doctype html>
    <img src="/pending-image"><div>Loading</div>
    <script>
      document.addEventListener('DOMContentLoaded', () => {
        requestAnimationFrame(() => {
          const canvas = document.body.appendChild(document.createElement('canvas'));
          canvas.getContext('webgl');
          window.ticks = 0;
          requestAnimationFrame(function animate() {
            document.querySelector('div').textContent = String(++window.ticks);
            requestAnimationFrame(animate);
          });
        });
      });
    </script>`);
  try {
    await cdp.send('Page.navigate', { url: folder.panelUrl });
    await waitInPage("document.querySelector('iframe').contentWindow.ticks >= 3");
    await cdp.evaluate("document.getElementById('freeze').click()");
    await waitInPage("document.getElementById('status').textContent.startsWith('멈춤')", 1000);
    const ticks = await inFrame('w.ticks');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(await inFrame('w.ticks'), ticks);
    assert.equal(await inFrame('w.document.readyState'), 'interactive');
  } finally {
    gate.resolve();
  }
});

for (const [mode, name] of [
  ['load', 'early input sees the canvas and listeners installed on load'],
  ['manual', 'manual freeze releases a waiting action without load'],
  ['automatic', 'automatic freeze still waits for load before sending input'],
]) {
  test(name, { skip: SKIP }, async () => {
    const manual = mode === 'manual';
    const automatic = mode === 'automatic';
    const folder = await uploadPlayFolder('loading', { readyAfterMs: manual ? 60000 : 0 });
    const gate = Promise.withResolvers();
    blockedImage = gate.promise;
    bucket.set(fileKey(folder.id, 'index.html'), `<!doctype html>
      <canvas width="300" height="150"></canvas><img src="/pending-image">
      <script>
        const game = document.querySelector('canvas');
        game.getContext('2d').fillRect(0, 0, 10, 10);
        game.addEventListener('pointerdown', () => window.inputReadyState = document.readyState);
        requestAnimationFrame(() => game.getContext('2d').fillRect(5, 5, 10, 10));
        window.onload = () => {
          game.height = 600;
          game.getContext('2d').fillRect(0, 0, 10, 10);
          game.addEventListener('pointerdown', () => window.pressed = true);
        };
      </script>`);
    try {
      await cdp.send('Page.navigate', { url: folder.panelUrl });
      await waitInPage("document.querySelector('iframe').contentDocument.readyState === 'interactive' && document.querySelector('iframe').contentDocument.querySelector('canvas')");
      if (automatic) await waitInPage("document.getElementById('status').textContent.startsWith('멈춤')");
      await cdp.evaluate(`(() => {
        window.playroomPlay.send('press 20,${manual ? 20 : 500} 0.016s').then(
          () => window.answer = 'sent', error => window.answer = error.message);
      })()`);
      await cdp.evaluate(`new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      })`);
      assert.equal(await cdp.evaluate('window.answer ?? null'), null);
      if (manual) {
        await cdp.evaluate("document.getElementById('freeze').click()");
        await waitInPage("document.getElementById('status').textContent.startsWith('멈춤')");
        assert.equal(await inFrame('w.document.readyState'), 'interactive');
      } else {
        gate.resolve();
      }
      await waitInPage('window.answer');
      assert.equal(await cdp.evaluate('window.answer'), 'sent');
      assert.equal(await inFrame('w.inputReadyState'), manual ? 'interactive' : 'complete');
      if (!manual) assert.equal(await inFrame('w.pressed'), true);
    } finally {
      gate.resolve();
    }
  });
}
