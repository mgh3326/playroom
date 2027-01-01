// Writes a folder shaped like a Unity web build: a loader, and brotli packed
// framework, data and wasm, all reached by relative paths.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';

// (module (func (export "answer") (result i32) i32.const 42))
export const WASM = Buffer.from(
  '0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b',
  'hex',
);
export const DATA = Buffer.from('unity-like data\n'.repeat(4096));
const FRAMEWORK = 'window.unityFramework = { name: "framework" };\n';

const LOADER = `window.createUnityInstance = async function (status) {
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'Build/demo.framework.js.br';
    script.onload = resolve;
    script.onerror = () => reject(new Error('framework did not load'));
    document.body.appendChild(script);
  });
  const data = await fetch('Build/demo.data.br').then((response) => response.arrayBuffer());
  const wasm = await WebAssembly.instantiateStreaming(fetch('Build/demo.wasm.br'));
  status.textContent =
    'loaded ' + window.unityFramework.name + ' data=' + data.byteLength + ' wasm=' + wasm.instance.exports.answer();
};
`;

const INDEX = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>unity-like build</title>
<link rel="shortcut icon" href="TemplateData/favicon.ico">
<body>
<p id="status">loading</p>
<script src="Build/demo.loader.js"></script>
<script>
  createUnityInstance(document.getElementById('status')).catch((error) => console.error(error.message));
</script>
`;

export async function writeUnityLikeBuild(dir) {
  await mkdir(join(dir, 'Build'), { recursive: true });
  await mkdir(join(dir, 'TemplateData'), { recursive: true });
  await writeFile(join(dir, 'index.html'), INDEX);
  await writeFile(join(dir, 'TemplateData/favicon.ico'), Buffer.from([0, 0, 1, 0, 0, 0]));
  await writeFile(join(dir, 'Build/demo.loader.js'), LOADER);
  await writeFile(join(dir, 'Build/demo.framework.js.br'), brotliCompressSync(FRAMEWORK));
  await writeFile(join(dir, 'Build/demo.data.br'), brotliCompressSync(DATA));
  await writeFile(join(dir, 'Build/demo.wasm.br'), brotliCompressSync(WASM));
}

const PLAY_INDEX = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<title>play test page</title>
<style>html,body{margin:0;padding:0}canvas{display:block;width:160px;height:90px}</style>
</head>
<body>
<canvas id="game-canvas" width="160" height="90"></canvas>
<p id="visible">보이는 글 0</p>
<audio id="tone"></audio>
<script src="game.js"></script>
</body>
</html>
`;

const PLAY_CONFIG = {
  readyAfterMs: 500,
  controls: {
    가속: { hold: { x: 0.75, y: 0.75 } },
    핸들: {
      wheel: { centre: { x: 0.25, y: 0.75 }, radius: 0.15, startAngle: 0 },
      release: '핸들 놓기',
    },
  },
};

function playGame({ webgl = false, storage = false } = {}) {
  return `(function () {
  'use strict';
  var canvas = document.getElementById('game-canvas');
  var visible = document.getElementById('visible');
  var test = window.__playTest = {
    frames: 0,
    firstFrameStamp: null,
    lastFrameStamp: null,
    lastDate: null,
    lastPerf: null,
    timerTicks: 0,
    intervalTicks: 0,
    lastTimerDate: null,
    lastTimerPerf: null,
    pointerDowns: 0,
    pointerUps: 0,
    pointerMoves: 0,
    touchStarts: 0,
    touchEnds: 0,
    touchMoves: 0,
    mouseDowns: 0,
    mouseUps: 0,
    keyDowns: 0,
    keyUps: 0,
    pointerActive: 0,
    pointerActiveMax: 0,
    touchActiveMax: 0,
    activePointers: {},
    activeKeys: {},
    pointerDownStamps: [],
    pointerDownCoords: [],
    pointerUpCoords: [],
    lastPointerMove: null,
    lastKeyDown: null,
    lastKeyUp: null,
    lastTouchStamp: null,
    maxTouchesSeen: 0,
    storageValue: null,
    audioMuted: false,
    flat: false
  };

  window.__playTest.makeFlat = function () {
    test.flat = true;
  };

  window.playroomWords = function () { return '게임 단어'; };

  var context;
  var gl = null;
  if (${webgl ? 'true' : 'false'}) {
    gl = canvas.getContext('webgl');
    if (gl) {
      gl.enable(gl.SCISSOR_TEST);
      window.__playTest.lose = function () {
        var ext = gl.getExtension('WEBGL_lose_context');
        if (ext) ext.loseContext();
      };
    }
  } else {
    context = canvas.getContext('2d');
  }

  if (${storage ? 'true' : 'false'}) {
    var source = location.pathname.indexOf('/~step/') >= 0 ? 'step' : 'normal';
    test.storageValue = source;
    try { localStorage.setItem('probe', source); } catch (error) {}
    try {
      var request = indexedDB.open('probe', 1);
      request.onupgradeneeded = function () {
        if (!request.result.objectStoreNames.contains('kv')) request.result.createObjectStore('kv');
      };
      request.onsuccess = function () {
        var db = request.result;
        try {
          var tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(source, 'value');
        } catch (error) {}
      };
    } catch (error) {}
  }

  function draw(stamp) {
    test.frames += 1;
    if (test.firstFrameStamp === null) test.firstFrameStamp = stamp;
    test.lastFrameStamp = stamp;
    test.lastDate = Date.now();
    test.lastPerf = performance.now();
    var step = test.frames % 60;
    if (test.flat) {
      if (gl) {
        gl.disable(gl.SCISSOR_TEST);
        gl.clearColor(0.5, 0.5, 0.5, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      } else if (context) {
        context.fillStyle = '#f7f7f7';
        context.fillRect(0, 0, 160, 90);
      }
      visible.textContent = '보이는 글 ' + test.frames;
      requestAnimationFrame(draw);
      return;
    }
    if (gl) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, 80, 90);
      gl.clearColor(0.15 + step / 200, 0.25, 0.55, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.scissor(80, 0, 80, 90);
      gl.clearColor(0.85, 0.25 + step / 150, 0.15, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else if (context) {
      context.fillStyle = '#f7f7f7';
      context.fillRect(0, 0, 160, 90);
      context.fillStyle = '#c33';
      context.fillRect(step * 2, 20, 24, 50);
      context.fillStyle = '#36c';
      context.fillRect(150 - step * 2, 10, 12, 24);
    }
    visible.textContent = '보이는 글 ' + test.frames;
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);

  function tick() {
    test.timerTicks += 1;
    test.lastTimerDate = Date.now();
    test.lastTimerPerf = performance.now();
    setTimeout(tick, 100);
  }
  setTimeout(tick, 100);
  setInterval(function () { test.intervalTicks += 1; }, 250);

  function pointerStamp(event) {
    return { x: event.clientX, y: event.clientY, t: performance.now(), id: event.pointerId };
  }
  canvas.addEventListener('pointerdown', function (event) {
    test.pointerDowns += 1;
    test.activePointers[event.pointerId] = true;
    test.pointerActive = Object.keys(test.activePointers).length;
    test.pointerActiveMax = Math.max(test.pointerActiveMax, test.pointerActive);
    test.pointerDownStamps.push(performance.now());
    test.pointerDownCoords.push([event.clientX, event.clientY]);
  });
  canvas.addEventListener('pointerup', function (event) {
    test.pointerUps += 1;
    delete test.activePointers[event.pointerId];
    test.pointerActive = Object.keys(test.activePointers).length;
    test.pointerUpCoords.push([event.clientX, event.clientY]);
  });
  canvas.addEventListener('pointermove', function (event) {
    test.pointerMoves += 1;
    test.lastPointerMove = [event.clientX, event.clientY];
  });
  canvas.addEventListener('touchstart', function (event) {
    test.touchStarts += 1;
    test.maxTouchesSeen = Math.max(test.maxTouchesSeen, event.touches.length);
    test.touchActiveMax = Math.max(test.touchActiveMax, event.touches.length);
    test.lastTouchStamp = performance.now();
  });
  canvas.addEventListener('touchmove', function (event) {
    test.touchMoves += 1;
    test.touchActiveMax = Math.max(test.touchActiveMax, event.touches.length);
  });
  canvas.addEventListener('touchend', function (event) {
    test.touchEnds += 1;
    test.lastTouchStamp = performance.now();
  });
  canvas.addEventListener('mousedown', function () { test.mouseDowns += 1; });
  canvas.addEventListener('mouseup', function () { test.mouseUps += 1; });
  canvas.addEventListener('keydown', function (event) {
    test.keyDowns += 1;
    test.activeKeys[event.key] = true;
    test.lastKeyDown = { key: event.key, code: event.code, keyCode: event.keyCode, t: performance.now() };
  });
  canvas.addEventListener('keyup', function (event) {
    test.keyUps += 1;
    delete test.activeKeys[event.key];
    test.lastKeyUp = { key: event.key, code: event.code, keyCode: event.keyCode, t: performance.now() };
  });
})();
`;
}

const STORAGE_READER = `
window.__playTest.readStores = function () {
  return new Promise(function (resolve) {
    var answer = { local: null, idb: null };
    try { answer.local = localStorage.getItem('probe'); } catch (error) {}
    try {
      var request = indexedDB.open('probe', 1);
      request.onupgradeneeded = function () {
        if (!request.result.objectStoreNames.contains('kv')) request.result.createObjectStore('kv');
      };
      request.onerror = function () { resolve(answer); };
      request.onsuccess = function () {
        var db = request.result;
        try {
          var tx = db.transaction('kv', 'readonly');
          var get = tx.objectStore('kv').get('value');
          get.onsuccess = function () { answer.idb = get.result === undefined ? null : get.result; resolve(answer); };
          get.onerror = function () { resolve(answer); };
        } catch (error) { resolve(answer); }
      };
    } catch (error) { resolve(answer); }
  });
};
`;

/** Writes a small animated test page with touch, key and clock counters. */
export async function writePlayBuild(dir, { webgl = false, storage = false, readyAfterMs = 500 } = {}) {
  await mkdir(dir, { recursive: true });
  const config = { ...PLAY_CONFIG, readyAfterMs };
  const game = `${playGame({ webgl, storage })}${storage ? `\n${STORAGE_READER}` : ''}`;
  await writeFile(join(dir, 'index.html'), PLAY_INDEX);
  await writeFile(join(dir, 'game.js'), game);
  await writeFile(join(dir, 'playroom-play.json'), `${JSON.stringify(config)}\n`);
}
