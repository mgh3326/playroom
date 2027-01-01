// Writes a folder shaped like a Unity web build: a loader, and brotli packed
// framework, data and wasm, all reached by relative paths, plus small play-mode test pages.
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

function playIndex({ responsive = false, bigCanvas = false, baseHref = null } = {}) {
  const width = bigCanvas ? 500 : 160;
  const height = bigCanvas ? 500 : 90;
  const style = responsive
    ? 'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}canvas{display:block;width:100vw;height:100vh}'
    : `html,body{margin:0;padding:0}canvas{display:block;width:${width}px;height:${height}px}`;
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
${baseHref ? `<base href="${baseHref}">` : ''}
<title>play test page</title>
<style>${style}</style>
</head>
<body>
<canvas id="game-canvas" width="${width}" height="${height}"></canvas>
<p id="visible">보이는 글 0</p>
<audio id="tone"></audio>
<script src="game.js"></script>
</body>
</html>
`;
}

function playGame({
  webgl = false,
  storage = false,
  promiseLoop = false,
  noRaf = false,
  responsive = false,
  drawOnce = false,
  preventTouch = false,
  preventPointer = false,
  eventPaint = false,
  bigCanvas = false,
  clickPaintOnly = false,
  lateStartMs = 0,
} = {}) {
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
    drawCount: 0,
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
    clicks: 0,
    keyDowns: 0,
    keyUps: 0,
    pointerActive: 0,
    pointerActiveMax: 0,
    pointerFrames: 0,
    keyFrames: 0,
    touchActiveMax: 0,
    lastUpCapture: null,
    bodyUpCapture: null,
    activePointers: {},
    activeKeys: {},
    pointerDownStamps: [],
    pointerUpStamps: [],
    pointerDownEventStamps: [],
    pointerUpEventStamps: [],
    pointerDownCoords: [],
    pointerUpCoords: [],
    lastPointerMove: null,
    lastKeyDown: null,
    lastKeyUp: null,
    lastTouchStamp: null,
    maxTouchesSeen: 0,
    pointerCaptures: 0,
    pointerCaptureErrors: 0,
    storageValue: null,
    audioMuted: false,
    flat: false
  };

  window.__playTest.makeFlat = function () {
    test.flat = true;
  };

  window.playroomWords = function () { return '게임 단어'; };

  if (${responsive ? 'true' : 'false'}) {
    canvas.width = window.innerWidth || 160;
    canvas.height = window.innerHeight || 90;
  }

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

  function countFrame(stamp) {
    test.frames += 1;
    if (test.firstFrameStamp === null) test.firstFrameStamp = stamp;
    test.lastFrameStamp = stamp;
    test.lastDate = Date.now();
    test.lastPerf = performance.now();
  }

  function drawFlat() {
    if (gl) {
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0.5, 0.5, 0.5, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else if (context) {
      context.fillStyle = '#f7f7f7';
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    test.drawCount += 1;
  }

  function drawNormal() {
    var step = test.frames % 61;
    if (${bigCanvas ? 'true' : 'false'}) {
      var image = context.createImageData(canvas.width, canvas.height);
      var pixels = image.data;
      var seed = 123456789;
      for (var index = 0; index < pixels.length; index += 4) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        pixels[index] = seed & 255;
        pixels[index + 1] = (seed >>> 8) & 255;
        pixels[index + 2] = (seed >>> 16) & 255;
        pixels[index + 3] = 255;
      }
      context.putImageData(image, 0, 0);
      test.drawCount += 1;
      return;
    }
    if (gl) {
      var width = Math.max(1, Math.floor(canvas.width / 2));
      var height = canvas.height;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, width, height);
      gl.clearColor(0.15 + step / 200, 0.25, 0.55, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.scissor(width, 0, canvas.width - width, height);
      gl.clearColor(0.85, 0.25 + step / 150, 0.15, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else if (context) {
      context.fillStyle = '#f7f7f7';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = '#c33';
      var w = canvas.width;
      var h = canvas.height;
      context.fillRect((step * 2) % Math.max(1, w - 24), Math.round(h * 0.2), Math.max(1, Math.round(w * 0.15)), Math.round(h * 0.55));
      context.fillStyle = '#36c';
      context.fillRect(Math.max(0, w - 12 - ((step * 2) % Math.max(1, w - 12))), Math.round(h * 0.1), Math.max(1, Math.round(w * 0.075)), Math.round(h * 0.27));
    }
    test.drawCount += 1;
  }

  function present(stamp) {
    countFrame(stamp);
    if (Object.keys(test.activePointers).length > 0) test.pointerFrames += 1;
    if (Object.keys(test.activeKeys).length > 0) test.keyFrames += 1;
    if (test.flat) {
      drawFlat();
      visible.textContent = '보이는 글 ' + test.frames;
      return;
    }
    if (${drawOnce ? 'true' : 'false'} && test.drawCount > 0) {
      visible.textContent = '보이는 글 ' + test.frames;
      return;
    }
    drawNormal();
    visible.textContent = '보이는 글 ' + test.frames;
  }

  var loop = function (stamp) {
    present(stamp);
    requestAnimationFrame(loop);
  };
  if (${noRaf ? 'true' : 'false'}) {
    setTimeout(function () { present(performance.now()); }, 50);
    setInterval(function () { present(performance.now()); }, 120);
  } else if (${promiseLoop ? 'true' : 'false'}) {
    (async function () {
      for (;;) {
        var stamp = await new Promise(function (resolve) { requestAnimationFrame(resolve); });
        await Promise.resolve();
        present(stamp);
      }
    })();
  } else if (${lateStartMs > 0 ? 'true' : 'false'}) {
    setTimeout(function () { requestAnimationFrame(loop); }, ${Number(lateStartMs) || 0});
  } else {
    requestAnimationFrame(loop);
  }

  function tick() {
    test.timerTicks += 1;
    test.lastTimerDate = Date.now();
    test.lastTimerPerf = performance.now();
    setTimeout(tick, 100);
  }
  setTimeout(tick, 100);
  setInterval(function () { test.intervalTicks += 1; }, 250);

  function paintOnEvent() {
    if (!${eventPaint ? 'true' : 'false'} || !context) return;
    context.fillStyle = '#0a0';
    context.fillRect(20, 20, 40, 24);
    test.drawCount += 1;
  }

  canvas.addEventListener('pointerdown', function (event) {
    test.pointerDowns += 1;
    test.activePointers[event.pointerId] = true;
    test.pointerActive = Object.keys(test.activePointers).length;
    test.pointerActiveMax = Math.max(test.pointerActiveMax, test.pointerActive);
    test.pointerDownStamps.push(performance.now());
    test.pointerDownEventStamps.push(event.timeStamp);
    test.pointerDownCoords.push([event.clientX, event.clientY]);
    try {
      canvas.setPointerCapture(event.pointerId);
      test.pointerCaptures += 1;
    } catch (error) {
      test.pointerCaptureErrors += 1;
    }
    if (${preventPointer ? 'true' : 'false'}) event.preventDefault();
  });
  canvas.addEventListener('pointerup', function (event) {
    test.pointerUps += 1;
    delete test.activePointers[event.pointerId];
    test.pointerActive = Object.keys(test.activePointers).length;
    test.pointerUpStamps.push(performance.now());
    test.pointerUpEventStamps.push(event.timeStamp);
    test.pointerUpCoords.push([event.clientX, event.clientY]);
    test.lastUpCapture = canvas.hasPointerCapture(event.pointerId);
    test.bodyUpCapture = document.body.hasPointerCapture ? document.body.hasPointerCapture(event.pointerId) : false;
    if (!${clickPaintOnly ? 'true' : 'false'}) paintOnEvent();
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
    if (${preventTouch ? 'true' : 'false'}) event.preventDefault();
  });
  canvas.addEventListener('touchmove', function (event) {
    test.touchMoves += 1;
    test.touchActiveMax = Math.max(test.touchActiveMax, event.touches.length);
  });
  canvas.addEventListener('touchend', function (event) {
    test.touchEnds += 1;
    test.lastTouchStamp = performance.now();
    if (${preventTouch ? 'true' : 'false'}) event.preventDefault();
  });
  canvas.addEventListener('mousedown', function () { test.mouseDowns += 1; });
  canvas.addEventListener('mouseup', function () { test.mouseUps += 1; });
  canvas.addEventListener('click', function () { test.clicks += 1; paintOnEvent(); });
  canvas.addEventListener('keydown', function (event) {
    test.keyDowns += 1;
    test.activeKeys[event.key] = true;
    test.lastKeyDown = { key: event.key, code: event.code, keyCode: event.keyCode, t: performance.now(), eventStamp: event.timeStamp };
  });
  canvas.addEventListener('keyup', function (event) {
    test.keyUps += 1;
    delete test.activeKeys[event.key];
    test.lastKeyUp = { key: event.key, code: event.code, keyCode: event.keyCode, t: performance.now(), eventStamp: event.timeStamp };
    if (!${clickPaintOnly ? 'true' : 'false'}) paintOnEvent();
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

/** Writes a small test page with animation, touch/key counters and clock probes. */
export async function writePlayBuild(dir, { readyAfterMs = 500, ...options } = {}) {
  await mkdir(dir, { recursive: true });
  const config = { ...PLAY_CONFIG, readyAfterMs };
  const game = `${playGame(options)}${options.storage ? `\n${STORAGE_READER}` : ''}`;
  await writeFile(join(dir, 'index.html'), playIndex(options));
  const gameDir = options.baseHref ? join(dir, options.baseHref) : dir;
  await mkdir(gameDir, { recursive: true });
  await writeFile(join(gameDir, 'game.js'), game);
  await writeFile(join(dir, 'playroom-play.json'), `${JSON.stringify(config)}\n`);
}
