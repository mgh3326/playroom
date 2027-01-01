// The script placed before the game in ~step/. It owns the game clock in this
// frame, runs real input over virtual steps, and sends pictures to the panel.
// Kept as a string so the worker can place it inline without extra routes.
export const STEP_RUNTIME = String.raw`
(function (config) {
  'use strict';
  var RealDate = Date;
  var realDateNow = RealDate.now.bind(RealDate);
  var realPerfNow = performance.now.bind(performance);
  var realRAF = window.requestAnimationFrame.bind(window);
  var realCAF = window.cancelAnimationFrame.bind(window);
  var realSetTimeout = window.setTimeout.bind(window);
  var realClearTimeout = window.clearTimeout.bind(window);
  var realLoadTime = realDateNow();
  var CFG = config || {};
  var controls = CFG.controls || {};
  var readyAfterMs = typeof CFG.readyAfterMs === 'number' ? CFG.readyAfterMs : 3000;
  var STORE_PREFIX = '~step:';
  var runMatch = /[?&]run=([^&#]*)/.exec(window.location.search || '');
  var RUN_TOKEN = runMatch ? decodeURIComponent(runMatch[1]) : '';
  var pendingRaf = new Map();
  var nextRafId = 1;
  var rafNativeHandle = null;
  var timers = new Map();
  var nextTimerId = 1;
  var readyTimer = null;
  var readyPoll = null;
  var loadFallback = null;
  var firstFrameSeen = false;
  var mode = 'running';
  var frozen = false;
  var lost = false;
  var webglMissing = false;
  var frozenBasePerf = 0;
  var frozenBaseDate = 0;
  var virtualPerf = 0;
  var stepCount = 0;
  var audioContexts = [];
  var snapshotCanvas = document.createElement('canvas');
  var snapshotCtx = snapshotCanvas.getContext('2d');
  var snapshotValid = false;
  var snapshotWidth = 0;
  var snapshotHeight = 0;
  var hasShownPicture = false;
  var activePointers = new Map();
  var syntheticPointerIds = new Set();
  var capturedPointers = new Map();
  var wheelStates = new Map();
  var nextFingerId = 1;

  function reportErrorAsync(error) {
    try {
      if (typeof window.reportError === 'function') window.reportError(error);
      else realSetTimeout(function () { throw error; }, 0);
    } catch (e) {}
  }

  // ---- storage: game-visible names are unchanged; the backing names are prefixed.

  function storageProxy(native) {
    if (!native) return native;
    var api = {
      getItem: function (key) {
        try { return native.getItem(STORE_PREFIX + String(key)); } catch (e) { return null; }
      },
      setItem: function (key, value) {
        native.setItem(STORE_PREFIX + String(key), String(value));
      },
      removeItem: function (key) {
        try { native.removeItem(STORE_PREFIX + String(key)); } catch (e) {}
      },
      clear: function () {
        try {
          var keys = [];
          for (var i = 0; i < native.length; i += 1) {
            var key = native.key(i);
            if (key && key.indexOf(STORE_PREFIX) === 0) keys.push(key);
          }
          for (var j = 0; j < keys.length; j += 1) native.removeItem(keys[j]);
        } catch (e) {}
      }
    };
    return new Proxy(api, {
      get: function (target, prop) {
        if (prop === 'getItem' || prop === 'setItem' || prop === 'removeItem' || prop === 'clear') return target[prop];
        if (prop === 'length') {
          var count = 0;
          try {
            for (var i = 0; i < native.length; i += 1) {
              var item = native.key(i);
              if (item && item.indexOf(STORE_PREFIX) === 0) count += 1;
            }
          } catch (e) {}
          return count;
        }
        if (prop === 'key') {
          return function (index) {
            try {
              var at = 0;
              for (var i = 0; i < native.length; i += 1) {
                var item = native.key(i);
                if (item && item.indexOf(STORE_PREFIX) === 0) {
                  if (at === index) return item.slice(STORE_PREFIX.length);
                  at += 1;
                }
              }
            } catch (e) {}
            return null;
          };
        }
        if (typeof prop === 'symbol') return undefined;
        var value = target.getItem(prop);
        return value === null ? Reflect.get(target, prop) : value;
      },
      set: function (target, prop, value) {
        target.setItem(prop, value);
        return true;
      },
      deleteProperty: function (target, prop) {
        target.removeItem(prop);
        return true;
      },
      has: function (target, prop) {
        return target.getItem(prop) !== null;
      },
      ownKeys: function () {
        var keys = [];
        try {
          for (var i = 0; i < native.length; i += 1) {
            var item = native.key(i);
            if (item && item.indexOf(STORE_PREFIX) === 0) keys.push(item.slice(STORE_PREFIX.length));
          }
        } catch (e) {}
        return keys;
      },
      getOwnPropertyDescriptor: function (target, prop) {
        var value = target.getItem(prop);
        if (value === null) return undefined;
        return { value: value, writable: true, enumerable: true, configurable: true };
      }
    });
  }

  try {
    var localStorageProxy = storageProxy(window.localStorage);
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      enumerable: true,
      get: function () { return localStorageProxy; }
    });
  } catch (e) {}
  try {
    var sessionStorageProxy = storageProxy(window.sessionStorage);
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      enumerable: true,
      get: function () { return sessionStorageProxy; }
    });
  } catch (e) {}
  try {
    if (window.indexedDB) {
      var realIDB = window.indexedDB;
      var idbProxy = new Proxy(realIDB, {
        get: function (target, prop) {
          if (prop === 'open') {
            return function (name, version) {
              if (version === undefined) return target.open(STORE_PREFIX + String(name));
              return target.open(STORE_PREFIX + String(name), version);
            };
          }
          if (prop === 'deleteDatabase') {
            return function (name) { return target.deleteDatabase(STORE_PREFIX + String(name)); };
          }
          if (prop === 'databases') {
            return function () {
              return target.databases().then(function (list) {
                var out = [];
                for (var i = 0; i < list.length; i += 1) {
                  var entry = list[i];
                  if (entry && typeof entry.name === 'string' && entry.name.indexOf(STORE_PREFIX) === 0) {
                    var copy = {};
                    for (var key in entry) copy[key] = entry[key];
                    copy.name = entry.name.slice(STORE_PREFIX.length);
                    out.push(copy);
                  }
                }
                return out;
              });
            };
          }
          var value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      Object.defineProperty(window, 'indexedDB', {
        configurable: true,
        enumerable: true,
        get: function () { return idbProxy; }
      });
    }
  } catch (e) {}

  // ---- sound is muted in this mode.

  function muteMedia(el) {
    try {
      el.muted = true;
      el.defaultMuted = true;
    } catch (e) {}
  }
  function muteTree(root) {
    if (!root) return;
    try {
      if (root.nodeType === 1 && (root.tagName === 'AUDIO' || root.tagName === 'VIDEO')) muteMedia(root);
      if (root.querySelectorAll) {
        var list = root.querySelectorAll('audio,video');
        for (var i = 0; i < list.length; i += 1) muteMedia(list[i]);
      }
    } catch (e) {}
  }
  function muteAll() {
    muteTree(document);
    for (var i = 0; i < audioContexts.length; i += 1) {
      try {
        var result = audioContexts[i].suspend();
        if (result && result.catch) result.catch(function () {});
      } catch (e) {}
    }
  }
  try {
    if (window.HTMLMediaElement && window.HTMLMediaElement.prototype) {
      var originalPlay = window.HTMLMediaElement.prototype.play;
      window.HTMLMediaElement.prototype.play = function () {
        muteMedia(this);
        return originalPlay.apply(this, arguments);
      };
    }
  } catch (e) {}
  try {
    var RealAudio = window.Audio;
    if (RealAudio) {
      var MutedAudio = function (src) {
        var element = new RealAudio(src);
        muteMedia(element);
        return element;
      };
      MutedAudio.prototype = RealAudio.prototype;
      window.Audio = MutedAudio;
    }
  } catch (e) {}
  try {
    var RealAC = window.AudioContext || window.webkitAudioContext;
    if (RealAC) {
      var MutedAC = new Proxy(RealAC, {
        construct: function (target, args) {
          var context = Reflect.construct(target, args, target);
          audioContexts.push(context);
          try {
            Object.defineProperty(context, 'resume', {
              configurable: true,
              value: function () { return Promise.resolve(); }
            });
          } catch (e) {
            try { context.resume = function () { return Promise.resolve(); }; } catch (e2) {}
          }
          try {
            var pending = context.suspend();
            if (pending && pending.catch) pending.catch(function () {});
          } catch (e) {}
          return context;
        }
      });
      try { window.AudioContext = MutedAC; } catch (e) {}
      try { if (window.webkitAudioContext) window.webkitAudioContext = MutedAC; } catch (e) {}
    }
  } catch (e) {}
  try {
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j += 1) muteTree(added[j]);
      }
    });
    var observeRoot = document.documentElement || document;
    observer.observe(observeRoot, { childList: true, subtree: true });
  } catch (e) {}
  muteAll();

  // ---- WebGL availability is checked without touching the game canvas.

  try {
    var probe = document.createElement('canvas');
    var probeGl = probe.getContext('webgl2') || probe.getContext('webgl') || probe.getContext('experimental-webgl');
    if (probeGl) {
      var loseExt = probeGl.getExtension('WEBGL_lose_context');
      if (loseExt) loseExt.loseContext();
    } else {
      webglMissing = true;
    }
  } catch (e) {
    webglMissing = true;
  }

  try {
    var originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, options) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
        var next = {};
        if (options && typeof options === 'object') {
          for (var key in options) next[key] = options[key];
        }
        next.preserveDrawingBuffer = true;
        return originalGetContext.call(this, type, next);
      }
      return originalGetContext.call(this, type, options);
    };
  } catch (e) {}
  try {
    var elementProto = Element.prototype;
    if (elementProto.setPointerCapture) {
      var originalSetCapture = elementProto.setPointerCapture;
      elementProto.setPointerCapture = function (pointerId) {
        if (syntheticPointerIds.has(pointerId)) {
          var handles = capturedPointers.get(pointerId);
          if (!handles) {
            handles = new Set();
            capturedPointers.set(pointerId, handles);
          }
          handles.add(this);
          return;
        }
        return originalSetCapture.call(this, pointerId);
      };
    }
    if (elementProto.releasePointerCapture) {
      var originalReleaseCapture = elementProto.releasePointerCapture;
      elementProto.releasePointerCapture = function (pointerId) {
        if (syntheticPointerIds.has(pointerId)) {
          var handles = capturedPointers.get(pointerId);
          if (handles) {
            handles.delete(this);
            if (!handles.size) capturedPointers.delete(pointerId);
          }
          return;
        }
        return originalReleaseCapture.call(this, pointerId);
      };
    }
    if (elementProto.hasPointerCapture) {
      var originalHasCapture = elementProto.hasPointerCapture;
      elementProto.hasPointerCapture = function (pointerId) {
        if (syntheticPointerIds.has(pointerId)) {
          var handles = capturedPointers.get(pointerId);
          return Boolean(handles && handles.has(this));
        }
        return originalHasCapture.call(this, pointerId);
      };
    }
  } catch (e) {}

  // ---- clock, owned from the first script.

  function perfNow() {
    return mode === 'running' ? realPerfNow() : virtualPerf;
  }
  function dateMs() {
    return mode === 'running' ? realDateNow() : frozenBaseDate + (virtualPerf - frozenBasePerf);
  }
  function dateNowInteger() {
    return Math.floor(dateMs());
  }

  var PlayDate = new Proxy(RealDate, {
    construct: function (target, args, newTarget) {
      if (args.length === 0) {
        return Reflect.construct(target, [dateNowInteger()], newTarget === PlayDate ? target : newTarget);
      }
      return Reflect.construct(target, args, newTarget === PlayDate ? target : newTarget);
    },
    apply: function (target, thisArg, args) {
      if (args.length === 0) return new RealDate(dateNowInteger()).toString();
      return Reflect.apply(target, thisArg, args);
    },
    get: function (target, prop) {
      if (prop === 'now') return function () { return dateNowInteger(); };
      return target[prop];
    }
  });
  try { window.Date = PlayDate; } catch (e) {}
  try {
    Object.defineProperty(performance, 'now', {
      configurable: true,
      writable: true,
      value: function () { return perfNow(); }
    });
  } catch (e) {
    try { performance.now = function () { return perfNow(); }; } catch (e2) {}
  }

  function getMainCanvas() {
    var list = document.querySelectorAll('canvas');
    var best = null;
    var bestArea = -1;
    for (var i = 0; i < list.length; i += 1) {
      var rect = list[i].getBoundingClientRect();
      var area = Math.max(0, rect.width) * Math.max(0, rect.height);
      if (area > bestArea || (area === bestArea && best === null)) {
        best = list[i];
        bestArea = area;
      }
    }
    return best;
  }
  function canvasShownSize() {
    var canvas = getMainCanvas();
    if (!canvas) return { width: 0, height: 0, canvas: null, rect: null };
    var rect = canvas.getBoundingClientRect();
    var width = Math.round(rect.width || canvas.width || 0);
    var height = Math.round(rect.height || canvas.height || 0);
    return { width: width, height: height, canvas: canvas, rect: rect };
  }
  function contentSize() {
    var canvas = getMainCanvas();
    if (canvas) {
      var rect = canvas.getBoundingClientRect();
      return {
        width: Math.max(1, Math.round(rect.width || canvas.width || 1)),
        height: Math.max(1, Math.round(rect.height || canvas.height || 1))
      };
    }
    var doc = document.documentElement;
    var body = document.body;
    return {
      width: Math.max(1, Math.round(Math.max(doc ? doc.scrollWidth : 0, body ? body.scrollWidth : 0))),
      height: Math.max(1, Math.round(Math.max(doc ? doc.scrollHeight : 0, body ? body.scrollHeight : 0)))
    };
  }

  function sampleVariation() {
    if (!snapshotValid) return false;
    try {
      var width = snapshotCanvas.width;
      var height = snapshotCanvas.height;
      var points = [
        [0, 0],
        [width - 1, 0],
        [0, height - 1],
        [width - 1, height - 1],
        [Math.floor(width / 2), Math.floor(height / 2)]
      ];
      var first = null;
      for (var i = 0; i < points.length; i += 1) {
        var pixel = snapshotCtx.getImageData(points[i][0], points[i][1], 1, 1).data;
        if (first === null) first = [pixel[0], pixel[1], pixel[2], pixel[3]];
        else if (pixel[0] !== first[0] || pixel[1] !== first[1] || pixel[2] !== first[2] || pixel[3] !== first[3]) return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function captureFrameSnapshot() {
    if (lost) return;
    var info = canvasShownSize();
    if (!info.canvas || !info.width || !info.height) return;
    try {
      if (snapshotCanvas.width !== info.width) snapshotCanvas.width = info.width;
      if (snapshotCanvas.height !== info.height) snapshotCanvas.height = info.height;
      snapshotCtx.clearRect(0, 0, info.width, info.height);
      snapshotCtx.drawImage(info.canvas, 0, 0, info.width, info.height);
      snapshotWidth = info.width;
      snapshotHeight = info.height;
      snapshotValid = true;
      if (!hasShownPicture && sampleVariation()) hasShownPicture = true;
    } catch (e) {
      snapshotValid = false;
    }
  }

  function snapshotIsFlat() {
    if (!snapshotValid) return true;
    try {
      var data = snapshotCtx.getImageData(0, 0, snapshotCanvas.width, snapshotCanvas.height).data;
      if (!data.length) return true;
      var red = data[0];
      var green = data[1];
      var blue = data[2];
      var alpha = data[3];
      for (var i = 4; i < data.length; i += 4) {
        if (data[i] !== red || data[i + 1] !== green || data[i + 2] !== blue || data[i + 3] !== alpha) return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function checkShownOrLost() {
    if (lost || !snapshotValid) return false;
    var flat = snapshotIsFlat();
    if (!hasShownPicture && !flat) hasShownPicture = true;
    if (hasShownPicture && flat) {
      markLost('flat');
      return true;
    }
    return false;
  }

  function encodeSnapshot() {
    if (!snapshotValid) return null;
    try { return snapshotCanvas.toDataURL('image/png'); } catch (e) { return null; }
  }

  function collectVisibleText() {
    var text = '';
    try {
      text = document.body ? document.body.innerText : (document.documentElement ? document.documentElement.innerText : '');
    } catch (e) {
      text = '';
    }
    text = (text || '').trim();
    var extra = '';
    try {
      if (typeof window.playroomWords === 'function') {
        var words = window.playroomWords();
        if (words !== null && words !== undefined) {
          if (typeof words === 'string') extra = words;
          else if (Array.isArray(words)) extra = words.join(' ');
          else if (typeof words === 'object') extra = JSON.stringify(words);
          else extra = String(words);
        }
      }
    } catch (e) {}
    extra = extra.trim();
    if (text && extra) return text + '\n' + extra;
    return text || extra;
  }

  // ---- native requestAnimationFrame and timers, replaced by the step scheduler.

  function scheduleNativeRaf() {
    if (mode !== 'running' || rafNativeHandle !== null || pendingRaf.size === 0) return;
    rafNativeHandle = realRAF(function (stamp) {
      rafNativeHandle = null;
      if (mode !== 'running') return;
      var entries = [];
      pendingRaf.forEach(function (callback, id) { entries.push([id, callback]); });
      for (var i = 0; i < entries.length; i += 1) {
        var id = entries[i][0];
        var callback = entries[i][1];
        if (!pendingRaf.has(id)) continue;
        pendingRaf.delete(id);
        try { callback(stamp); } catch (error) { reportErrorAsync(error); }
      }
      captureFrameSnapshot();
      if (!firstFrameSeen) {
        firstFrameSeen = true;
        if (mode === 'running') postState();
        armReadyTimer();
      }
      if (mode === 'running' && pendingRaf.size > 0) scheduleNativeRaf();
    });
  }

  function clearReadyWatchers() {
    if (readyPoll !== null) {
      realClearTimeout(readyPoll);
      readyPoll = null;
    }
    if (loadFallback !== null) {
      realClearTimeout(loadFallback);
      loadFallback = null;
    }
  }

  function armReadyTimer() {
    if (mode !== 'running' || readyTimer !== null) return;
    clearReadyWatchers();
    if (readyAfterMs <= 0) {
      stopClock();
      if (!checkShownOrLost()) postState({ png: encodeSnapshot() });
      return;
    }
    readyTimer = realSetTimeout(function () {
      readyTimer = null;
      if (mode !== 'running') return;
      stopClock();
      if (!checkShownOrLost()) postState({ png: encodeSnapshot() });
    }, readyAfterMs);
  }

  function pollForFirstPicture() {
    readyPoll = null;
    if (mode !== 'running' || readyTimer !== null) return;
    captureFrameSnapshot();
    if (snapshotValid && !snapshotIsFlat()) {
      hasShownPicture = true;
      armReadyTimer();
      return;
    }
    readyPoll = realSetTimeout(pollForFirstPicture, 100);
  }

  function startReadyFallback() {
    if (mode !== 'running' || readyTimer !== null || readyPoll !== null || loadFallback !== null) return;
    readyPoll = realSetTimeout(pollForFirstPicture, 100);
    loadFallback = realSetTimeout(function () {
      loadFallback = null;
      if (mode !== 'running') return;
      stopClock();
      if (!checkShownOrLost()) postState({ png: encodeSnapshot() });
    }, Math.max(60000, readyAfterMs));
  }

  // The browser drains promises between native event listeners. Run a frame
  // callback in the first listener and resume in the second, so its picture is
  // captured in the same task even when the game chains many awaits.
  var checkpoints = new MessageChannel();
  var pendingCheckpoints = [];
  checkpoints.port1.onmessage = function () {
    var job = pendingCheckpoints[0];
    if (job.callback) {
      var callback = job.callback;
      try { callback(job.stamp); } catch (error) { reportErrorAsync(error); }
    }
  };
  checkpoints.port1.addEventListener('message', function () {
    pendingCheckpoints.shift().resolve();
  });

  function microtaskCheckpoint(callback, stamp) {
    return new Promise(function (resolve) {
      pendingCheckpoints.push({ callback: callback, stamp: stamp, resolve: resolve });
      checkpoints.port2.postMessage(null);
    });
  }

  function requestAnimationFrameWrapped(callback) {
    if (typeof callback !== 'function') throw new TypeError('requestAnimationFrame callback must be a function');
    var id = nextRafId;
    nextRafId += 1;
    pendingRaf.set(id, callback);
    if (mode === 'running') scheduleNativeRaf();
    return id;
  }

  function cancelAnimationFrameWrapped(id) {
    pendingRaf.delete(id);
  }

  function normalizeDelay(delay) {
    var value = Number(delay);
    if (!Number.isFinite(value) || value < 0) return 0;
    return value;
  }

  function scheduleTimerNative(id) {
    var timer = timers.get(id);
    if (!timer || mode !== 'running' || timer.nativeId !== null) return;
    var wait = Math.max(0, timer.due - realPerfNow());
    if (wait > 2147483647) wait = 2147483647;
    timer.nativeId = realSetTimeout(function () {
      timer.nativeId = null;
      fireTimer(id);
    }, wait);
  }

  function fireTimer(id) {
    var timer = timers.get(id);
    if (!timer) return;
    timer.nativeId = null;
    if (lost) {
      if (timer.kind === 'timeout') timers.delete(id);
      return;
    }
    if (timer.kind === 'timeout') timers.delete(id);
    if (timer.kind === 'interval') {
      if (mode === 'running') timer.due = realPerfNow() + timer.delay;
      else timer.due += timer.delay;
    }
    try { timer.callback.apply(window, timer.args); } catch (error) { reportErrorAsync(error); }
    if (timer.kind === 'interval' && timers.has(id) && mode === 'running') scheduleTimerNative(id);
  }

  function addTimer(kind, callback, delay, args) {
    var fn = callback;
    if (typeof fn !== 'function') {
      var source = String(fn);
      fn = function () { (0, eval)(source); };
    }
    var value = normalizeDelay(delay);
    var intervalDelay = kind === 'interval' ? Math.max(value, 4) : value;
    var id = nextTimerId;
    nextTimerId += 1;
    var timer = {
      kind: kind,
      callback: fn,
      args: args,
      delay: intervalDelay,
      due: perfNow() + (kind === 'interval' ? intervalDelay : value),
      nativeId: null
    };
    timers.set(id, timer);
    if (mode === 'running') scheduleTimerNative(id);
    return id;
  }

  function clearTimer(id) {
    var timer = timers.get(id);
    if (!timer) return;
    if (timer.nativeId !== null) {
      realClearTimeout(timer.nativeId);
      timer.nativeId = null;
    }
    timers.delete(id);
  }

  async function fireTimersUpTo(target, eligibleBelow) {
    var guard = 0;
    while (guard < 20000 && !lost) {
      guard += 1;
      var bestId = null;
      var bestDue = Infinity;
      timers.forEach(function (timer, id) {
        if (id < eligibleBelow && timer.due <= target + 1e-9) {
          if (timer.due < bestDue || (timer.due === bestDue && (bestId === null || id < bestId))) {
            bestDue = timer.due;
            bestId = id;
          }
        }
      });
      if (bestId === null) break;
      var timer = timers.get(bestId);
      if (!timer) continue;
      if (timer.kind === 'timeout') timers.delete(bestId);
      else timer.due += timer.delay;
      try { timer.callback.apply(window, timer.args); } catch (error) { reportErrorAsync(error); }
      await microtaskCheckpoint();
    }
  }

  try {
    window.requestAnimationFrame = requestAnimationFrameWrapped;
    window.cancelAnimationFrame = cancelAnimationFrameWrapped;
    window.setTimeout = function (callback, delay) {
      var args = [];
      for (var i = 2; i < arguments.length; i += 1) args.push(arguments[i]);
      return addTimer('timeout', callback, delay, args);
    };
    window.clearTimeout = clearTimer;
    window.setInterval = function (callback, delay) {
      var args = [];
      for (var i = 2; i < arguments.length; i += 1) args.push(arguments[i]);
      return addTimer('interval', callback, delay, args);
    };
    window.clearInterval = clearTimer;
  } catch (e) {}

  function stopClock() {
    if (mode !== 'running') return;
    var perf = realPerfNow();
    var date = realDateNow();
    frozenBasePerf = perf;
    frozenBaseDate = date;
    virtualPerf = perf;
    stepCount = 0;
    mode = 'frozen';
    frozen = true;
    if (rafNativeHandle !== null) {
      realCAF(rafNativeHandle);
      rafNativeHandle = null;
    }
    if (readyTimer !== null) {
      realClearTimeout(readyTimer);
      readyTimer = null;
    }
    clearReadyWatchers();
    timers.forEach(function (timer) {
      if (timer.nativeId !== null) {
        realClearTimeout(timer.nativeId);
        timer.nativeId = null;
      }
    });
    muteAll();
    captureFrameSnapshot();
    if (!hasShownPicture && snapshotValid && sampleVariation()) hasShownPicture = true;
  }

  // ---- real input events on the game canvas.

  function activeFingerList() {
    var list = [];
    activePointers.forEach(function (finger) { list.push(finger); });
    return list;
  }

  function touchFor(finger) {
    var x = finger.clientX;
    var y = finger.clientY;
    var scrollX = window.scrollX || 0;
    var scrollY = window.scrollY || 0;
    if (typeof Touch === 'function') {
      try {
        return new Touch({
          identifier: finger.touchId,
          target: finger.canvas,
          clientX: x,
          clientY: y,
          screenX: x,
          screenY: y,
          pageX: x + scrollX,
          pageY: y + scrollY,
          radiusX: 1,
          radiusY: 1,
          force: 0.5
        });
      } catch (e) {}
    }
    return {
      identifier: finger.touchId,
      target: finger.canvas,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      pageX: x + scrollX,
      pageY: y + scrollY,
      radiusX: 1,
      radiusY: 1,
      force: 0.5
    };
  }

  function dispatchEventWithStamp(canvas, event) {
    try { Object.defineProperty(event, 'timeStamp', { configurable: true, value: perfNow() }); } catch (e) {}
    return canvas.dispatchEvent(event);
  }

  function dispatchTouchEvent(canvas, type, changed, current) {
    var touches = [];
    var targetTouches = [];
    var changedTouches = [];
    for (var i = 0; i < current.length; i += 1) {
      var t = touchFor(current[i]);
      touches.push(t);
      targetTouches.push(t);
    }
    for (var j = 0; j < changed.length; j += 1) changedTouches.push(touchFor(changed[j]));
    var event;
    try {
      event = new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        touches: touches,
        targetTouches: targetTouches,
        changedTouches: changedTouches
      });
    } catch (e) {
      event = document.createEvent('Event');
      event.initEvent(type, true, true);
      try {
        Object.defineProperty(event, 'touches', { value: touches });
        Object.defineProperty(event, 'targetTouches', { value: targetTouches });
        Object.defineProperty(event, 'changedTouches', { value: changedTouches });
      } catch (e2) {}
    }
    return dispatchEventWithStamp(canvas, event);
  }

  function pointerEvent(type, finger, buttons, pressure) {
    return new PointerEvent(type, {
      pointerId: finger.pointerId,
      pointerType: 'touch',
      isPrimary: finger.isPrimary,
      clientX: finger.clientX,
      clientY: finger.clientY,
      screenX: finger.clientX,
      screenY: finger.clientY,
      button: type === 'pointerup' ? 0 : 0,
      buttons: buttons,
      pressure: pressure,
      width: 1,
      height: 1,
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window
    });
  }

  function mouseEvent(type, finger, buttons) {
    return new MouseEvent(type, {
      clientX: finger.clientX,
      clientY: finger.clientY,
      screenX: finger.clientX,
      screenY: finger.clientY,
      button: 0,
      buttons: buttons,
      detail: 1,
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window
    });
  }

  function updateClientPoint(finger) {
    var canvas = finger.canvas;
    if (!canvas) return;
    var rect = canvas.getBoundingClientRect();
    var baseW = snapshotWidth || rect.width || 1;
    var baseH = snapshotHeight || rect.height || 1;
    var scaleX = rect.width ? rect.width / baseW : 1;
    var scaleY = rect.height ? rect.height / baseH : 1;
    finger.clientX = rect.left + finger.x * scaleX;
    finger.clientY = rect.top + finger.y * scaleY;
  }

  function newFinger(x, y, control) {
    var id = nextFingerId;
    nextFingerId += 1;
    var primary = activePointers.size === 0;
    return {
      id: id,
      pointerId: id,
      touchId: id,
      canvas: null,
      x: x,
      y: y,
      clientX: 0,
      clientY: 0,
      isPrimary: primary,
      mouse: primary,
      mouseCompatible: false,
      clickCompatible: false,
      down: false,
      control: control || null
    };
  }

  function dispatchPointerDown(finger) {
    var canvas = getMainCanvas();
    if (!canvas) return;
    syntheticPointerIds.add(finger.id);
    finger.canvas = canvas;
    updateClientPoint(finger);
    activePointers.set(finger.id, finger);
    finger.down = true;
    var pointerOk = dispatchEventWithStamp(canvas, pointerEvent('pointerdown', finger, 1, 0.5));
    var touchOk = dispatchTouchEvent(canvas, 'touchstart', [finger], activeFingerList());
    finger.mouseCompatible = Boolean(finger.mouse && pointerOk && touchOk);
    finger.clickCompatible = Boolean(finger.mouse && touchOk);
    if (finger.mouseCompatible) dispatchEventWithStamp(canvas, mouseEvent('mousedown', finger, 1));
  }

  function dispatchPointerMove(finger, x, y) {
    if (!finger.down || !finger.canvas) return;
    finger.x = x;
    finger.y = y;
    updateClientPoint(finger);
    var canvas = finger.canvas;
    dispatchEventWithStamp(canvas, pointerEvent('pointermove', finger, 1, 0.5));
    dispatchTouchEvent(canvas, 'touchmove', [finger], activeFingerList());
    if (finger.mouseCompatible) dispatchEventWithStamp(canvas, mouseEvent('mousemove', finger, 1));
  }

  function dispatchPointerUp(finger, click) {
    if (!finger.down || !finger.canvas) return;
    var canvas = finger.canvas;
    updateClientPoint(finger);
    activePointers.delete(finger.id);
    finger.down = false;
    dispatchEventWithStamp(canvas, pointerEvent('pointerup', finger, 0, 0));
    capturedPointers.delete(finger.pointerId);
    var touchOk = dispatchTouchEvent(canvas, 'touchend', [finger], activeFingerList());
    if (finger.mouseCompatible) dispatchEventWithStamp(canvas, mouseEvent('mouseup', finger, 0));
    if (click && finger.clickCompatible && touchOk) {
      dispatchEventWithStamp(canvas, mouseEvent('click', finger, 0));
    }
  }

  function keyDetails(token) {
    var named = {
      ' ': { key: ' ', code: 'Space', keyCode: 32 },
      Space: { key: ' ', code: 'Space', keyCode: 32 },
      스페이스: { key: ' ', code: 'Space', keyCode: 32 },
      Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
      엔터: { key: 'Enter', code: 'Enter', keyCode: 13 },
      Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
      Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
      Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
      Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
      Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
      Control: { key: 'Control', code: 'ControlLeft', keyCode: 17 },
      Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 }
    };
    if (Object.prototype.hasOwnProperty.call(named, token)) return named[token];
    if (/^[a-zA-Z]$/.test(token)) {
      var upper = token.toUpperCase();
      return { key: upper.toLowerCase(), code: 'Key' + upper, keyCode: upper.charCodeAt(0) };
    }
    if (/^[0-9]$/.test(token)) return { key: token, code: 'Digit' + token, keyCode: token.charCodeAt(0) };
    if (token.length === 1) return { key: token, code: '', keyCode: token.toUpperCase().charCodeAt(0) };
    return null;
  }

  function dispatchKey(canvas, type, details) {
    var event;
    try {
      event = new KeyboardEvent(type, {
        key: details.key,
        code: details.code,
        keyCode: details.keyCode,
        which: details.keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window
      });
    } catch (e) {
      event = document.createEvent('Event');
      event.initEvent(type, true, true);
    }
    try {
      if (event.keyCode !== details.keyCode) Object.defineProperty(event, 'keyCode', { value: details.keyCode });
      if (event.which !== details.keyCode) Object.defineProperty(event, 'which', { value: details.keyCode });
      if (event.key !== details.key) Object.defineProperty(event, 'key', { value: details.key });
      if (event.code !== details.code) Object.defineProperty(event, 'code', { value: details.code });
    } catch (e) {}
    return dispatchEventWithStamp(canvas, event);
  }

  function wheelPoint(wheel, angle) {
    var radians = angle * Math.PI / 180;
    return {
      x: wheel.centreX + wheel.radiusPx * Math.cos(radians),
      y: wheel.centreY + wheel.radiusPx * Math.sin(radians)
    };
  }

  function wheelStateFor(control, spec) {
    var state = wheelStates.get(control);
    if (!state) {
      state = { down: false, finger: null, angle: spec.startAngle };
      wheelStates.set(control, state);
    }
    return state;
  }

  function moveWheel(part, point) {
    part.state.angle = point.angle;
    if (part.finger) dispatchPointerMove(part.finger, point.x, point.y);
  }

  function startPart(part, k) {
    if (part.kind === 'pointer') {
      var finger = newFinger(part.x, part.y, null);
      part.finger = finger;
      dispatchPointerDown(finger);
      return;
    }
    if (part.kind === 'drag') {
      var dragFinger = newFinger(part.fromX, part.fromY, null);
      part.finger = dragFinger;
      dispatchPointerDown(dragFinger);
      return;
    }
    if (part.kind === 'hold') {
      var holdFinger = newFinger(part.x, part.y, part.control);
      part.finger = holdFinger;
      dispatchPointerDown(holdFinger);
      return;
    }
    if (part.kind === 'key') {
      var canvas = getMainCanvas();
      part.canvas = canvas;
      if (canvas) dispatchKey(canvas, 'keydown', part.details);
      return;
    }
    if (part.kind === 'wheel') {
      var state = wheelStateFor(part.control, part.wheel);
      part.state = state;
      if (!state.down) {
        var startPoint = part.path[0];
        var wheelFinger = newFinger(startPoint.x, startPoint.y, part.control);
        state.finger = wheelFinger;
        state.down = true;
        part.finger = wheelFinger;
        dispatchPointerDown(wheelFinger);
      } else {
        part.finger = state.finger;
      }
      return;
    }
    if (part.kind === 'release') {
      var releaseState = wheelStates.get(part.control);
      if (releaseState && releaseState.down && releaseState.finger) {
        dispatchPointerUp(releaseState.finger, false);
        releaseState.down = false;
        releaseState.finger = null;
      }
      if (releaseState) {
        var releaseSpec = controls[part.control] && controls[part.control].wheel;
        if (releaseSpec) releaseState.angle = releaseSpec.startAngle;
      }
      return;
    }
  }

  function movePart(part, k) {
    if (part.kind === 'drag') {
      var fraction = k / part.steps;
      var x = part.fromX + (part.toX - part.fromX) * fraction;
      var y = part.fromY + (part.toY - part.fromY) * fraction;
      dispatchPointerMove(part.finger, x, y);
      return;
    }
    if (part.kind === 'wheel') {
      moveWheel(part, part.path[k]);
    }
  }

  function endPart(part) {
    if (part.kind === 'pointer' || part.kind === 'drag' || part.kind === 'hold') {
      if (part.finger) {
        dispatchPointerUp(part.finger, part.kind === 'drag' ? false : part.click !== false);
        part.finger = null;
      }
    } else if (part.kind === 'key' && part.canvas) {
      dispatchKey(part.canvas, 'keyup', part.details);
    }
  }

  function shownFractionPoint(control, key) {
    var spec = controls[control] && controls[control][key];
    if (!spec) throw new Error('모르는 조작: ' + control);
    var size = canvasShownSize();
    var width = size.width || snapshotWidth;
    var height = size.height || snapshotHeight;
    return { x: spec.x * width, y: spec.y * height };
  }

  function prepareParts(parts) {
    var prepared = [];
    var claimed = new Set();
    function claim(input) {
      if (claimed.has(input)) throw new Error('한 동작에서 같은 키나 핸들을 두 번 쓸 수 없어요.');
      claimed.add(input);
    }

    var list = Array.isArray(parts) ? parts : [];
    for (var i = 0; i < list.length; i += 1) {
      var part = list[i];
      if (!part || typeof part !== 'object') throw new Error('잘못된 동작');
      var steps = part.steps;
      if (!Number.isInteger(steps) || steps < 1 || steps > 600) throw new Error('동작 시간이 너무 길어요');
      if (part.kind === 'pointer') {
        if (typeof part.x !== 'number' || typeof part.y !== 'number') throw new Error('잘못된 좌표');
        prepared.push({ kind: 'pointer', x: part.x, y: part.y, steps: steps, click: part.click, finger: null });
      } else if (part.kind === 'drag') {
        var values = [part.fromX, part.fromY, part.toX, part.toY];
        for (var v = 0; v < values.length; v += 1) if (typeof values[v] !== 'number') throw new Error('잘못된 좌표');
        prepared.push({
          kind: 'drag', fromX: part.fromX, fromY: part.fromY, toX: part.toX, toY: part.toY,
          steps: steps, click: false, finger: null
        });
      } else if (part.kind === 'key') {
        var details = keyDetails(String(part.token));
        if (!details) throw new Error('모르는 키: ' + String(part.token));
        claim('key:' + (details.code || details.key));
        prepared.push({ kind: 'key', details: details, steps: steps, canvas: null });
      } else if (part.kind === 'wait') {
        prepared.push({ kind: 'wait', steps: steps });
      } else if (part.kind === 'hold') {
        var holdPoint = shownFractionPoint(part.control, 'hold');
        prepared.push({
          kind: 'hold', control: part.control, x: holdPoint.x, y: holdPoint.y,
          steps: steps, click: true, finger: null
        });
      } else if (part.kind === 'wheel') {
        var wheelSpec = controls[part.control] && controls[part.control].wheel;
        if (!wheelSpec) throw new Error('모르는 조작: ' + part.control);
        if (part.direction !== 1 && part.direction !== -1) throw new Error('잘못된 방향');
        if (typeof part.degrees !== 'number' || !Number.isFinite(part.degrees)) throw new Error('잘못된 각도');
        var size = canvasShownSize();
        var width = size.width || snapshotWidth;
        var height = size.height || snapshotHeight;
        claim('wheel:' + part.control);
        var wheel = {
          centreX: wheelSpec.centre.x * width,
          centreY: wheelSpec.centre.y * height,
          radiusPx: wheelSpec.radius * Math.min(width, height),
          startAngle: wheelSpec.startAngle
        };
        var retained = wheelStates.get(part.control);
        var start = retained ? retained.angle : wheel.startAngle;
        var path = [];
        for (var k = 0; k <= steps; k += 1) {
          var angle = start + part.direction * part.degrees * (k / steps);
          var point = wheelPoint(wheel, angle);
          if (!Number.isFinite(point.x) || !Number.isFinite(point.y) ||
              point.x < -1e-6 || point.x > width + 1e-6 || point.y < -1e-6 || point.y > height + 1e-6) {
            throw new Error('그림 밖 좌표예요: ' + width + '×' + height);
          }
          path.push({ angle: angle, x: point.x, y: point.y });
        }
        prepared.push({
          kind: 'wheel', control: part.control, steps: steps, wheel: wheel,
          path: path, state: null, finger: null
        });
      } else if (part.kind === 'release') {
        if (!(controls[part.control] && controls[part.control].wheel)) throw new Error('모르는 조작: ' + part.control);
        claim('wheel:' + part.control);
        prepared.push({ kind: 'release', control: part.control, steps: steps });
      } else {
        throw new Error('모르는 동작');
      }
    }
    if (!prepared.length) throw new Error('동작이 비어 있어요');
    return prepared;
  }

  async function runStepFrame(stamp) {
    var entries = [];
    pendingRaf.forEach(function (callback, id) { entries.push([id, callback]); });
    for (var i = 0; i < entries.length; i += 1) {
      var id = entries[i][0];
      var callback = entries[i][1];
      if (!pendingRaf.has(id)) continue;
      pendingRaf.delete(id);
      await microtaskCheckpoint(callback, stamp);
    }
    captureFrameSnapshot();
  }

  async function runAction(plan) {
    if (lost) return { kind: 'playroom-step', type: 'actionDone', ok: false, error: '화면이 사라짐', lost: true };
    if (webglMissing) return { kind: 'playroom-step', type: 'actionDone', ok: false, error: 'WebGL을 쓸 수 없어요' };
    if (mode === 'running') stopClock();
    if (checkShownOrLost()) {
      return { kind: 'playroom-step', type: 'actionDone', ok: false, error: '화면이 사라짐', lost: true };
    }
    var beforePng = encodeSnapshot();
    var prepared;
    try {
      prepared = prepareParts(plan && plan.parts);
    } catch (error) {
      return { kind: 'playroom-step', type: 'actionDone', ok: false, error: error.message || String(error) };
    }
    var totalSteps = 0;
    for (var i = 0; i < prepared.length; i += 1) {
      var part = prepared[i];
      var needsRelease = part.kind === 'pointer' || part.kind === 'drag' || part.kind === 'hold' || part.kind === 'key';
      totalSteps = Math.max(totalSteps, part.steps + (needsRelease ? 1 : 0));
    }
    virtualPerf = frozenBasePerf + (stepCount * 1000) / 60;
    for (var s = 0; s < prepared.length; s += 1) startPart(prepared[s], 0);
    await microtaskCheckpoint();
    for (var k = 1; k <= totalSteps; k += 1) {
      stepCount += 1;
      virtualPerf = frozenBasePerf + (stepCount * 1000) / 60;
      var target = virtualPerf;
      for (var m = 0; m < prepared.length; m += 1) {
        if (k <= prepared[m].steps) movePart(prepared[m], k);
      }
      await microtaskCheckpoint();
      if (lost) break;
      var eligibleBelow = nextTimerId;
      await fireTimersUpTo(target, eligibleBelow);
      if (lost) break;
      await runStepFrame(target);
      if (lost) break;
      for (var e = 0; e < prepared.length; e += 1) {
        if (k === prepared[e].steps) endPart(prepared[e]);
      }
      await microtaskCheckpoint();
      if (lost) break;
    }
    checkShownOrLost();
    var afterPng = encodeSnapshot();
    return {
      kind: 'playroom-step',
      type: 'actionDone',
      ok: true,
      beforePng: beforePng,
      afterPng: afterPng,
      changed: beforePng !== afterPng,
      visibleText: collectVisibleText(),
      gameSeconds: stepCount / 60,
      wallSeconds: (realDateNow() - realLoadTime) / 1000,
      canvasSize: { width: canvasShownSize().width, height: canvasShownSize().height },
      gameSize: contentSize(),
      lost: lost
    };
  }

  // ---- messages to and from the panel.

  function post(message) {
    try {
      message.run = RUN_TOKEN;
      if (window.parent && window.parent !== window) window.parent.postMessage(message, '*');
    } catch (e) {}
  }

  function stateObject() {
    var size = canvasShownSize();
    return {
      kind: 'playroom-step',
      type: 'state',
      frozen: frozen,
      lost: lost,
      webglMissing: webglMissing,
      readyAfterMs: readyAfterMs,
      canvasSize: { width: size.width, height: size.height },
      gameSize: contentSize(),
      visibleText: collectVisibleText(),
      gameSeconds: stepCount / 60,
      wallSeconds: (realDateNow() - realLoadTime) / 1000
    };
  }

  function postState(extra) {
    var state = stateObject();
    if (extra) for (var key in extra) state[key] = extra[key];
    post(state);
  }

  function markLost(reason) {
    if (lost) return;
    if (mode === 'running') stopClock();
    lost = true;
    post({
      kind: 'playroom-step',
      type: 'lost',
      reason: reason,
      wallSeconds: (realDateNow() - realLoadTime) / 1000,
      gameSeconds: stepCount / 60
    });
    postState();
  }

  document.addEventListener('webglcontextlost', function (event) {
    if (event.target && event.target.tagName === 'CANVAS') markLost('webglcontextlost');
  }, true);

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.kind !== 'playroom-panel') return;
    if (event.source !== window.parent) return;
    if (data.type === 'stateRequest') {
      postState();
      return;
    }
    if (data.type === 'freeze') {
      var state;
      if (webglMissing) {
        state = stateObject();
        state.type = 'frozen';
        state.replyId = data.replyId;
        state.ok = false;
        state.error = 'WebGL을 쓸 수 없어요';
        post(state);
        return;
      }
      if (mode === 'running') stopClock();
      if (checkShownOrLost()) {
        state = stateObject();
        state.type = 'frozen';
        state.replyId = data.replyId;
        state.ok = false;
        state.error = '화면이 사라짐';
        post(state);
        return;
      }
      muteAll();
      state = stateObject();
      state.type = 'frozen';
      state.replyId = data.replyId;
      state.ok = true;
      state.png = encodeSnapshot();
      post(state);
      postState();
      return;
    }
    if (data.type === 'action') {
      var plan = data.plan || {};
      var replyId = data.replyId;
      runAction(plan).then(function (answer) {
        answer.replyId = replyId;
        post(answer);
        if (!lost) postState();
      }, function (error) {
        post({
          kind: 'playroom-step',
          type: 'actionDone',
          ok: false,
          error: error && error.message ? error.message : String(error),
          replyId: replyId
        });
      });
    }
  });

  window.addEventListener('DOMContentLoaded', function () {
    muteAll();
    postState();
  });
  window.addEventListener('load', function () {
    muteAll();
    // Let the game's load handlers size the canvas and attach input listeners first.
    realSetTimeout(function () {
      postState({ loaded: true });
      startReadyFallback();
    }, 0);
  });

  post({ kind: 'playroom-step', type: 'hello', webgl: !webglMissing, readyAfterMs: readyAfterMs, storagePrefix: STORE_PREFIX });
})
`;
