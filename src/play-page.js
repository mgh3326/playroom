// The panel page and the transformed game page. Both are generated from the
// folder's meta.json and playroom-play.json; nothing is written to the bucket.
import { PLAY_LIMITS } from './shared.js';
import { STEP_RUNTIME } from './step-runtime.js';

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const scriptJson = (value) =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const PANEL_SCRIPT = String.raw`
(function () {
  'use strict';
  var DATA = JSON.parse(document.getElementById('play-data').textContent);
  var meta = DATA.meta || {};
  var config = DATA.config || { readyAfterMs: 3000, controls: {} };
  var configError = DATA.configError || null;
  var controls = config.controls || {};
  var STEPS_PER_SECOND = 60;
  var MAX_RECORD_BYTES = 20000000;
  var viewport = config.size || '390x844';
  var sizeButtons = document.querySelectorAll('button[data-size]');
  var TRANSPARENT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
  var WEBGL_MISSING = 'WebGL을 쓸 수 없어요. 이 브라우저에서는 게임 화면을 만들 수 없어요.';
  var SENTENCE = '이 플레이는 동작과 동작 사이에 시간이 멈춰 있었습니다.';

  var iframe = document.getElementById('game');
  var gameWrap = document.getElementById('game-wrap');
  var panel = document.getElementById('panel');
  var statusEl = document.getElementById('status');
  var lossInfoEl = document.getElementById('loss-info');
  var errorEl = document.getElementById('error');
  var form = document.getElementById('action-form');
  var input = document.getElementById('action-input');
  var sendButton = document.getElementById('send');
  var buttonsEl = document.getElementById('buttons');
  var freezeButton = document.getElementById('freeze');
  var downloadHtmlButton = document.getElementById('download-html');
  var downloadTextButton = document.getElementById('download-text');
  var restartButton = document.getElementById('restart');
  var beforeContainer = document.getElementById('frame-before');
  var afterContainer = document.getElementById('frame-after');
  var sameEl = document.getElementById('same');
  var visibleTextEl = document.getElementById('visible-text');
  var historyEl = document.getElementById('history');
  var archiveSection = document.getElementById('archive-section');
  var archiveList = document.getElementById('archive-list');
  var webglNotice = document.getElementById('webgl-missing');

  var state = {
    actions: [],
    archived: [],
    gameSeconds: 0,
    currentVisibleText: '',
    lastPng: null,
    canvasSize: { width: 0, height: 0 },
    gameSize: { width: 0, height: 0 },
    frozen: false,
    manuallyFrozen: false,
    loadingSince: Date.now(),
    loaded: false,
    frameHello: false,
    webglMissing: false,
    lost: null,
    inFlightNumber: null,
    generation: 0,
    queue: Promise.resolve()
  };

  var nextReplyId = 1;
  var pendingReplies = new Map();
  var readyWaiters = [];

  function clearError() {
    errorEl.textContent = '';
  }
  function showError(text) {
    errorEl.textContent = text;
  }
  function oneLine(text) {
    return String(text == null ? '' : text).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }
  function formatBytes(bytes) {
    if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + ' GB';
    if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
    if (bytes >= 1e3) return (bytes / 1e3).toFixed(1) + ' kB';
    return bytes + ' B';
  }
  function secondsText(value) {
    var number = Number(value) || 0;
    var text = number.toFixed(3).replace(/0+$/, '');
    if (text.charAt(text.length - 1) === '.') text += '0';
    return text;
  }
  function folderDateText() {
    var pieces = [];
    if (meta.created) pieces.push('만든 ' + meta.created);
    if (meta.expires) pieces.push('까지 ' + meta.expires);
    return pieces.length ? pieces.join(', ') : '-';
  }
  function knownWords() {
    var words = ['누르기', '끌기', '키', '기다리기', 'press', 'drag', 'key', 'wait'];
    Object.keys(controls).forEach(function (name) {
      if (words.indexOf(name) < 0) words.push(name);
      var spec = controls[name];
      if (spec && spec.wheel) {
        ['왼쪽', '오른쪽', 'left', 'right'].forEach(function (direction) {
          var phrase = name + ' ' + direction;
          if (words.indexOf(phrase) < 0) words.push(phrase);
        });
        if (spec.release && words.indexOf(spec.release) < 0) words.push(spec.release);
      }
    });
    return words;
  }
  function unknownMessage(text) {
    return '모르는 동작이에요: "' + oneLine(text) + '". 아는 말: ' + knownWords().join(', ');
  }
  function parseDuration(numberText) {
    var seconds = Number(numberText);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('시간은 0보다 커야 해요.');
    if (seconds > 10) throw new Error('동작은 10초까지예요.');
    var steps = Math.round(seconds * STEPS_PER_SECOND);
    if (steps < 1) steps = 1;
    if (steps > 600) throw new Error('동작은 10초까지예요.');
    return steps;
  }
  function isKeyToken(token) {
    var named = ['Space', '스페이스', 'Enter', '엔터', 'Escape', 'Esc', 'Tab', 'Backspace', 'Shift', 'Control', 'Alt', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
    return token === ' ' || named.indexOf(token) >= 0 || /^[a-zA-Z0-9]$/.test(token) || token.length === 1;
  }
  var PRESS_RE = /^(누르기|누르고|press|tap)\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s+(?:for\s+)?(\d+(?:\.\d+)?|\.\d+)\s*(초|s|sec|secs|second|seconds)$/;
  var DRAG_RE = /^(끌기|drag)\s+(?:from\s+)?(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:에서|to|->)\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s+(?:for\s+)?(\d+(?:\.\d+)?|\.\d+)\s*(초|s|sec|secs|second|seconds)$/;
  var KEY_RE = /^(키|key)\s+(\S+)\s+(\d+(?:\.\d+)?|\.\d+)\s*(초|s|sec|secs|second|seconds)$/;
  var WAIT_RE = /^(기다리기|wait)\s+(\d+(?:\.\d+)?|\.\d+)\s*(초|s|sec|secs|second|seconds)$/;
  var HOLD_RE = /^(\d+(?:\.\d+)?|\.\d+)\s*(초|s|sec|secs|second|seconds)$/;
  var WHEEL_RE = /^(왼쪽|left|오른쪽|right)\s+(\d+(?:\.\d+)?|\.\d+)\s*(도|deg|degs|degree|degrees|°)(?:\s+(\d+(?:\.\d+)?|\.\d+)\s*(초|s|sec|secs|second|seconds))?$/;

  function parsePart(text) {
    var trimmed = text.trim();
    if (!trimmed) throw new Error(unknownMessage(text));
    var names = Object.keys(controls).slice().sort(function (a, b) { return b.length - a.length; });
    for (var r = 0; r < names.length; r += 1) {
      var release = controls[names[r]] && controls[names[r]].release;
      if (release && trimmed === release) {
        return { kind: 'release', control: names[r], steps: 1 };
      }
    }
    var match = PRESS_RE.exec(trimmed);
    if (match) {
      return { kind: 'pointer', x: Number(match[2]), y: Number(match[3]), steps: parseDuration(match[4]), click: true };
    }
    match = DRAG_RE.exec(trimmed);
    if (match) {
      return {
        kind: 'drag',
        fromX: Number(match[2]),
        fromY: Number(match[3]),
        toX: Number(match[4]),
        toY: Number(match[5]),
        steps: parseDuration(match[6])
      };
    }
    match = KEY_RE.exec(trimmed);
    if (match) {
      if (!isKeyToken(match[2])) throw new Error('모르는 키예요: ' + match[2]);
      return { kind: 'key', token: match[2], steps: parseDuration(match[3]) };
    }
    match = WAIT_RE.exec(trimmed);
    if (match) {
      return { kind: 'wait', steps: parseDuration(match[2]) };
    }
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      if (trimmed !== name && trimmed.indexOf(name + ' ') !== 0) continue;
      var rest = trimmed.slice(name.length).trim();
      var spec = controls[name];
      if (spec.hold) {
        var holdMatch = HOLD_RE.exec(rest);
        if (holdMatch) {
          return { kind: 'hold', control: name, steps: parseDuration(holdMatch[1]) };
        }
        continue;
      }
      if (spec.wheel) {
        var wheelMatch = WHEEL_RE.exec(rest);
        if (wheelMatch) {
          var direction = wheelMatch[1] === '왼쪽' || wheelMatch[1] === 'left' ? -1 : 1;
          var degrees = Number(wheelMatch[2]);
          if (!Number.isFinite(degrees) || degrees <= 0) throw new Error('각도는 0보다 커야 해요.');
          var wheelSteps = wheelMatch[4] !== undefined
            ? parseDuration(wheelMatch[4])
            : Math.round(0.5 * STEPS_PER_SECOND);
          return { kind: 'wheel', control: name, direction: direction, degrees: degrees, steps: wheelSteps };
        }
        continue;
      }
    }
    throw new Error(unknownMessage(trimmed));
  }

  function parseAction(text) {
    var words = String(text == null ? '' : text).trim();
    if (!words) throw new Error(unknownMessage(''));
    var rawParts = words.split('+').map(function (part) { return part.trim(); });
    if (rawParts.some(function (part) { return !part; })) throw new Error(unknownMessage(words));
    if (rawParts.length > 5) throw new Error('동작은 한 번에 5개 부분까지예요.');
    var parts = rawParts.map(parsePart);
    var maxSteps = 0;
    parts.forEach(function (part) { if (part.steps > maxSteps) maxSteps = part.steps; });
    if (maxSteps > 600) throw new Error('동작은 10초까지예요.');
    return { words: words, parts: parts, steps: maxSteps };
  }

  function validatePoints(parts, size) {
    if (!size || !size.width || !size.height) throw new Error('그림 크기를 아직 알 수 없어요.');
    function check(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > size.width || y > size.height) {
        throw new Error('그림 밖 좌표예요: ' + size.width + '×' + size.height);
      }
    }
    parts.forEach(function (part) {
      if (part.kind === 'pointer') check(part.x, part.y);
      if (part.kind === 'drag') {
        check(part.fromX, part.fromY);
        check(part.toX, part.toY);
      }
    });
  }

  function postToFrame(message) {
    message.kind = 'playroom-panel';
    if (!iframe.contentWindow) throw new Error('게임 화면이 아직 준비되지 않았어요.');
    iframe.contentWindow.postMessage(message, window.location.origin);
  }

  function requestFrame(type, payload) {
    return new Promise(function (resolve, reject) {
      if (!iframe.contentWindow) {
        reject(new Error('게임 화면이 아직 준비되지 않았어요.'));
        return;
      }
      var id = nextReplyId;
      nextReplyId += 1;
      var timer = window.setTimeout(function () {
        if (!pendingReplies.has(id)) return;
        pendingReplies.delete(id);
        reject(new Error('게임 화면 응답이 없어요.'));
      }, 60000);
      pendingReplies.set(id, { resolve: resolve, reject: reject, timer: timer, type: type });
      try {
        postToFrame(Object.assign({ type: type, replyId: id }, payload || {}));
      } catch (error) {
        window.clearTimeout(timer);
        pendingReplies.delete(id);
        reject(error);
      }
    });
  }

  function isReady(manual) {
    if (!state.frameHello) return false;
    if (manual) return state.loaded || state.canvasSize.width > 0;
    return state.frozen && (state.loaded || state.manuallyFrozen);
  }

  function settleReady() {
    if (!state.frameHello) return;
    var remaining = [];
    readyWaiters.forEach(function (waiter) {
      if (waiter.generation !== state.generation) {
        waiter.reject(new Error('처음부터 다시 시작했어요.'));
      } else if (state.webglMissing) {
        waiter.reject(new Error(WEBGL_MISSING));
      } else if (state.lost) {
        waiter.reject(new Error('화면이 사라짐'));
      } else if (isReady(waiter.manual)) {
        waiter.resolve();
      } else {
        remaining.push(waiter);
      }
    });
    readyWaiters = remaining;
  }

  function ensureReady(manual) {
    if (state.webglMissing) return Promise.reject(new Error(WEBGL_MISSING));
    if (isReady(manual)) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      readyWaiters.push({ manual: manual, resolve: resolve, reject: reject, generation: state.generation });
    });
  }

  function assertGeneration(generation) {
    if (generation !== state.generation) throw new Error('처음부터 다시 시작했어요.');
  }

  function applyIframeSize() {
    var dimensions = viewport.split('x');
    iframe.style.width = Math.max(Number(dimensions[0]), state.gameSize.width) + 'px';
    iframe.style.height = Math.max(Number(dimensions[1]), state.gameSize.height) + 'px';
  }

  function setDisabled(disabled) {
    input.disabled = disabled;
    sendButton.disabled = disabled;
    freezeButton.disabled = false;
    var buttons = buttonsEl.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i += 1) buttons[i].disabled = disabled;
  }

  function markWebglMissing() {
    if (state.webglMissing) return;
    state.webglMissing = true;
    gameWrap.hidden = true;
    webglNotice.hidden = false;
    setDisabled(true);
    settleReady();
    renderAll();
  }

  function onLost(message) {
    if (state.lost) return;
    state.lost = {
      actionNumber: state.inFlightNumber || state.actions.length,
      wallSeconds: typeof message.wallSeconds === 'number' ? message.wallSeconds : 0
    };
    state.frozen = true;
    settleReady();
    pendingReplies.forEach(function (entry, id) {
      if (entry.type === 'action') return;
      window.clearTimeout(entry.timer);
      pendingReplies.delete(id);
      entry.reject(new Error('화면이 사라짐'));
    });
    setDisabled(true);
    renderAll();
  }

  function applyState(message) {
    if (message.webglMissing) markWebglMissing();
    if (message.canvasSize && message.canvasSize.width > 0) {
      state.canvasSize = { width: message.canvasSize.width, height: message.canvasSize.height };
    }
    if (message.gameSize && message.gameSize.width > 0) {
      state.gameSize = { width: message.gameSize.width, height: message.gameSize.height };
      applyIframeSize();
    }
    if (typeof message.frozen === 'boolean') state.frozen = message.frozen;
    if (typeof message.gameSeconds === 'number') state.gameSeconds = message.gameSeconds;
    if (typeof message.visibleText === 'string') state.currentVisibleText = message.visibleText;
    if (message.png !== undefined) state.lastPng = message.png;
    if (message.loaded) state.loaded = true;
    settleReady();
    renderAll();
  }

  function applyFrozenResult(result) {
    if (!result.ok) {
      if (result.lost) onLost(result);
      throw new Error(result.error || '멈출 수 없어요.');
    }
    state.frozen = true;
    if (result.canvasSize && result.canvasSize.width > 0) {
      state.canvasSize = { width: result.canvasSize.width, height: result.canvasSize.height };
    }
    if (result.gameSize && result.gameSize.width > 0) {
      state.gameSize = { width: result.gameSize.width, height: result.gameSize.height };
      applyIframeSize();
    }
    if (result.png !== undefined) state.lastPng = result.png;
    if (typeof result.visibleText === 'string') state.currentVisibleText = result.visibleText;
    if (typeof result.gameSeconds === 'number') state.gameSeconds = result.gameSeconds;
    settleReady();
    renderAll();
  }

  function freezeFrame() {
    return ensureReady(true).then(function () {
      if (state.frozen && state.lastPng) return null;
      return requestFrame('freeze').then(applyFrozenResult);
    }).then(function () {
      state.manuallyFrozen = true;
      settleReady();
    });
  }

  function actionLine(action) {
    return [
      action.number,
      oneLine(action.words),
      (Number(action.gameSeconds) || 0).toFixed(3),
      (Number(action.wallSeconds) || 0).toFixed(3),
      oneLine(action.visibleText),
      action.changed ? '바뀜' : '그대로',
      oneLine(action.memo)
    ].join('\t');
  }

  function doSend(rawText, generation) {
    var words = String(rawText == null ? '' : rawText).trim();
    clearError();
    if (state.lost) {
      showError('화면이 사라짐');
      return Promise.reject(new Error('화면이 사라짐'));
    }
    if (configError) {
      showError(configError);
      return Promise.reject(new Error(configError));
    }
    if (state.webglMissing) {
      showError(WEBGL_MISSING);
      return Promise.reject(new Error(WEBGL_MISSING));
    }
    var parsed;
    try {
      parsed = parseAction(words);
    } catch (error) {
      showError(error.message);
      return Promise.reject(error);
    }
    return ensureReady().then(function () {
      assertGeneration(generation);
      validatePoints(parsed.parts, state.canvasSize);
      if (state.lost) throw new Error('화면이 사라짐');
      if (state.webglMissing) throw new Error(WEBGL_MISSING);
      var number = state.actions.length + 1;
      state.inFlightNumber = number;
      return requestFrame('action', { plan: { words: parsed.words, parts: parsed.parts } });
    }).then(function (result) {
      assertGeneration(generation);
      state.inFlightNumber = null;
      if (!result || !result.ok) {
        var reason = result && result.error ? result.error : '동작을 보내지 못했어요.';
        showError(reason);
        throw new Error(reason);
      }
      var record = {
        number: state.actions.length + 1,
        words: oneLine(parsed.words),
        before: result.beforePng || null,
        after: result.afterPng || null,
        width: (result.canvasSize && result.canvasSize.width) || state.canvasSize.width || 1,
        height: (result.canvasSize && result.canvasSize.height) || state.canvasSize.height || 1,
        changed: Boolean(result.changed),
        visibleText: result.visibleText || '',
        gameSeconds: typeof result.gameSeconds === 'number' ? result.gameSeconds : state.gameSeconds,
        wallSeconds: typeof result.wallSeconds === 'number' ? result.wallSeconds : 0,
        memo: ''
      };
      state.gameSeconds = record.gameSeconds;
      state.currentVisibleText = record.visibleText;
      state.lastPng = record.after;
      if (result.canvasSize && result.canvasSize.width > 0) state.canvasSize = result.canvasSize;
      if (result.gameSize && result.gameSize.width > 0) {
        state.gameSize = result.gameSize;
        applyIframeSize();
      }
      state.actions.push(record);
      clearError();
      renderAll();
      return actionLine(record);
    }).catch(function (error) {
      if (generation === state.generation) {
        state.inFlightNumber = null;
        if (error && error.message && error.message !== '화면이 사라짐' && error.message !== WEBGL_MISSING) {
          if (!errorEl.textContent) showError(error.message);
        }
      }
      throw error;
    });
  }

  function sendAction(text) {
    var generation = state.generation;
    var task = state.queue.then(function () {
      assertGeneration(generation);
      return doSend(text, generation);
    });
    state.queue = task.then(function () {}, function () {});
    return task;
  }

  function cloneAction(action) {
    return Object.assign({}, action);
  }
  function cloneRecord(record) {
    return {
      actions: (record.actions || []).map(cloneAction),
      lost: record.lost ? Object.assign({}, record.lost) : null
    };
  }
  function currentRecord() {
    return {
      actions: state.actions.map(cloneAction),
      lost: state.lost ? Object.assign({}, state.lost) : null
    };
  }

  function makeMarks(axis, side, length) {
    var marks = document.createElement('div');
    marks.className = 'marks ' + axis + ' ' + side;
    var values = [0, Math.round(length / 4), Math.round(length / 2), Math.round(length * 3 / 4), length];
    if (length <= 2) values = [0, length];
    values.forEach(function (value) {
      var span = document.createElement('span');
      span.textContent = String(value);
      marks.appendChild(span);
    });
    if (axis === 'x') marks.style.width = length + 'px';
    else marks.style.height = length + 'px';
    if (side === 'top') marks.setAttribute('aria-label', '가로 좌표 ' + values.join(', ') + '픽셀');
    else if (side === 'left') marks.setAttribute('aria-label', '세로 좌표 ' + values.join(', ') + '픽셀');
    else marks.setAttribute('aria-hidden', 'true');
    return marks;
  }

  function renderFramed(container, src, width, height, alt) {
    var w = Math.max(1, Math.round(width || 1));
    var h = Math.max(1, Math.round(height || 1));
    container.innerHTML = '';
    var framed = document.createElement('div');
    framed.className = 'framed';
    framed.style.setProperty('--img-w', w + 'px');
    framed.style.setProperty('--img-h', h + 'px');
    framed.appendChild(makeMarks('x', 'top', w));
    framed.appendChild(makeMarks('y', 'left', h));
    var img = document.createElement('img');
    img.className = 'shot-img';
    img.alt = alt;
    img.width = w;
    img.height = h;
    img.src = src || TRANSPARENT;
    framed.appendChild(img);
    framed.appendChild(makeMarks('y', 'right', h));
    framed.appendChild(makeMarks('x', 'bottom', w));
    container.appendChild(framed);
  }

  function updateStatus() {
    if (state.lost) {
      statusEl.textContent = '화면이 사라짐';
      lossInfoEl.hidden = false;
      lossInfoEl.textContent = '동작 ' + state.lost.actionNumber + '번 · 로딩 후 ' + secondsText(state.lost.wallSeconds) + '초';
      return;
    }
    lossInfoEl.hidden = true;
    lossInfoEl.textContent = '';
    if (state.webglMissing) {
      statusEl.textContent = 'WebGL을 쓸 수 없어요';
      return;
    }
    if (!state.frozen) {
      statusEl.textContent = '게임을 불러오는 중 · ' + Math.floor((Date.now() - state.loadingSince) / 1000) + '초';
      return;
    }
    statusEl.textContent = '멈춤 · 게임 시간 ' + secondsText(state.gameSeconds) + '초 · 동작 ' + state.actions.length + '번';
  }

  function renderButtons() {
    buttonsEl.innerHTML = '';
    var entries = [];
    entries.push('기다리기 1초');
    Object.keys(controls).forEach(function (name) {
      var spec = controls[name];
      if (spec.hold) entries.push(name + ' 0.5초');
      else if (spec.wheel) {
        entries.push(name + ' 왼쪽 90도');
        entries.push(name + ' 오른쪽 90도');
        if (spec.release) entries.push(spec.release);
      }
    });
    entries.forEach(function (action) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = action;
      button.addEventListener('click', function () {
        sendAction(action).catch(function () {});
      });
      buttonsEl.appendChild(button);
    });
    if (state.lost || state.webglMissing || configError) setDisabled(true);
  }

  function renderShots() {
    var action = state.actions.length ? state.actions[state.actions.length - 1] : null;
    var width = state.canvasSize.width || (action && action.width) || 1;
    var height = state.canvasSize.height || (action && action.height) || 1;
    var beforeSrc = action ? action.before : state.lastPng;
    var afterSrc = action ? action.after : null;
    renderFramed(beforeContainer, beforeSrc, width, height, '동작 전 그림');
    renderFramed(afterContainer, afterSrc, width, height, '동작 후 그림');
    sameEl.hidden = !action || action.changed;
  }

  function renderHistory() {
    historyEl.innerHTML = '';
    var list = state.actions.slice().reverse();
    list.forEach(function (action) {
      var item = document.createElement('li');
      var line = document.createElement('p');
      line.className = 'line';
      line.textContent =
        '동작 ' + action.number + ' · ' + action.words +
        ' · 게임 ' + action.gameSeconds.toFixed(3) + '초' +
        ' · 로딩 후 ' + action.wallSeconds.toFixed(3) + '초' +
        ' · ' + (action.changed ? '바뀜' : '화면이 그대로예요');
      item.appendChild(line);
      if (action.visibleText) {
        var words = document.createElement('p');
        words.className = 'seen';
        words.textContent = oneLine(action.visibleText);
        item.appendChild(words);
      }
      var label = document.createElement('label');
      label.textContent = '메모';
      var memo = document.createElement('input');
      memo.type = 'text';
      memo.maxLength = 200;
      memo.placeholder = '한 줄 메모';
      memo.setAttribute('aria-label', '동작 ' + action.number + ' 메모');
      memo.value = action.memo || '';
      memo.addEventListener('input', function () {
        action.memo = oneLine(memo.value);
      });
      label.appendChild(memo);
      item.appendChild(label);
      historyEl.appendChild(item);
    });
  }

  function renderArchive() {
    archiveSection.hidden = state.archived.length === 0;
    archiveList.innerHTML = '';
    state.archived.forEach(function (entry) {
      var record = entry.record;
      var item = document.createElement('li');
      var label = document.createElement('span');
      label.textContent = '이전 기록 ' + entry.id + ' (' + record.actions.length + '동작) ';
      item.appendChild(label);
      var htmlButton = document.createElement('button');
      htmlButton.type = 'button';
      htmlButton.textContent = '기록 받기';
      htmlButton.setAttribute('aria-label', '이전 기록 ' + entry.id + ' 기록 받기');
      htmlButton.addEventListener('click', function () { downloadHtmlRecord(record); });
      item.appendChild(htmlButton);
      var textButton = document.createElement('button');
      textButton.type = 'button';
      textButton.textContent = '글 기록 받기';
      textButton.setAttribute('aria-label', '이전 기록 ' + entry.id + ' 글 기록 받기');
      textButton.addEventListener('click', function () { downloadTextRecord(record); });
      item.appendChild(textButton);
      archiveList.appendChild(item);
    });
  }

  function renderAll() {
    updateStatus();
    renderShots();
    visibleTextEl.textContent = state.currentVisibleText || '';
    renderHistory();
    renderArchive();
  }

  function buildHtmlRecord(record) {
    var parts = [];
    parts.push('<!doctype html>');
    parts.push('<html lang="ko">');
    parts.push('<head>');
    parts.push('<meta charset="utf-8">');
    parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
    parts.push('<title>' + escapeHtml(meta.title || '기록') + '</title>');
    parts.push('<style>body{font:15px/1.45 system-ui,sans-serif;max-width:1100px;margin:20px auto;padding:0 12px}figure{margin:0}figure img{display:block;max-width:none}article{border-top:1px solid #aaa;padding-top:12px;margin-top:18px}.pictures{display:flex;gap:16px;flex-wrap:wrap}.seen{white-space:pre-wrap}.lost{font-weight:700}</style>');
    parts.push('</head>');
    parts.push('<body>');
    parts.push('<h1>' + escapeHtml(meta.title || '기록') + '</h1>');
    parts.push('<p>폴더 날짜: ' + escapeHtml(folderDateText()) + '</p>');
    parts.push('<p>크기: ' + escapeHtml(formatBytes(Number(meta.size) || 0)) + '</p>');
    parts.push('<p>브라우저: ' + escapeHtml(navigator.userAgent) + '</p>');
    parts.push('<p>' + SENTENCE + '</p>');
    if (record.lost) {
      parts.push('<p class="lost">화면이 사라짐 · 동작 ' + record.lost.actionNumber + '번 · 로딩 후 ' + escapeHtml(secondsText(record.lost.wallSeconds)) + '초</p>');
    }
    (record.actions || []).forEach(function (action) {
      var w = Math.max(1, Math.round(action.width || 1));
      var h = Math.max(1, Math.round(action.height || 1));
      parts.push('<article>');
      parts.push('<h2>동작 ' + action.number + ': ' + escapeHtml(action.words) + '</h2>');
      parts.push('<p>게임 시간: ' + action.gameSeconds.toFixed(3) + '초 · 로딩 후: ' + action.wallSeconds.toFixed(3) + '초 · 화면: ' + (action.changed ? '바뀜' : '화면이 그대로예요') + '</p>');
      parts.push('<p>메모: ' + escapeHtml(action.memo || '') + '</p>');
      parts.push('<div class="pictures">');
      parts.push('<figure><figcaption>동작 전</figcaption><img src="' + (action.before || TRANSPARENT) + '" width="' + w + '" height="' + h + '" alt="동작 ' + action.number + ' 전 그림"></figure>');
      parts.push('<figure><figcaption>동작 후</figcaption><img src="' + (action.after || TRANSPARENT) + '" width="' + w + '" height="' + h + '" alt="동작 ' + action.number + ' 후 그림"></figure>');
      parts.push('</div>');
      parts.push('<p>보이는 글:</p>');
      parts.push('<p class="seen">' + escapeHtml(action.visibleText || '') + '</p>');
      parts.push('</article>');
    });
    parts.push('</body>');
    parts.push('</html>');
    return parts.join('\n');
  }

  function buildTextRecord(record) {
    var lines = [
      '제목: ' + oneLine(meta.title || ''),
      '폴더 날짜: ' + oneLine(folderDateText()),
      '크기: ' + formatBytes(Number(meta.size) || 0),
      '브라우저: ' + oneLine(navigator.userAgent),
      SENTENCE
    ];
    (record.actions || []).forEach(function (action) { lines.push(actionLine(action)); });
    if (record.lost) {
      lines.push('화면이 사라짐\t동작 ' + record.lost.actionNumber + '번\t로딩 후 ' + secondsText(record.lost.wallSeconds) + '초');
    }
    return lines.join('\n') + '\n';
  }

  function downloadBlob(content, type, filename) {
    var blob = new Blob([content], { type: type });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function shrinkPng(dataUrl) {
    if (!dataUrl) return Promise.resolve(dataUrl);
    return new Promise(function (resolve, reject) {
      var image = new Image();
      image.onload = function () {
        var width = Math.max(1, Math.round(image.naturalWidth * 0.7));
        var height = Math.max(1, Math.round(image.naturalHeight * 0.7));
        var canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(image, 0, 0, width, height);
        resolve(canvas.toDataURL('image/png'));
      };
      image.onerror = function () { reject(new Error('그림을 줄이지 못했어요.')); };
      image.src = dataUrl;
    });
  }

  function fitHtmlRecord(record) {
    var copy = cloneRecord(record);
    var html = buildHtmlRecord(copy);
    var size = function (text) { return new TextEncoder().encode(text).length; };
    var count = copy.actions.length;
    var index = 0;
    copy.actions.forEach(function (action) { action.reduced = false; });
    function step() {
      if (size(html) <= MAX_RECORD_BYTES) return Promise.resolve(html);
      for (var tries = 0; tries < count; tries += 1) {
        if (index >= count) index = 0;
        var action = copy.actions[index];
        index = (index + 1) % count;
        if (action.reduced) continue;
        return Promise.all([shrinkPng(action.before), shrinkPng(action.after)]).then(function (pair) {
          action.before = pair[0];
          action.after = pair[1];
          action.width = Math.max(1, Math.round((action.width || 1) * 0.7));
          action.height = Math.max(1, Math.round((action.height || 1) * 0.7));
          if (action.width <= 1 && action.height <= 1) action.reduced = true;
          html = buildHtmlRecord(copy);
          return step();
        });
      }
      return Promise.reject(new Error('기록이 20 MB를 넘어서 HTML 파일로 받을 수 없어요.'));
    }
    return step();
  }

  function downloadHtmlRecord(record) {
    clearError();
    return fitHtmlRecord(record).then(function (html) {
      downloadBlob(html, 'text/html;charset=utf-8', 'playroom-record.html');
    }).catch(function (error) {
      showError(error.message || String(error));
    });
  }

  function downloadTextRecord(record) {
    clearError();
    downloadBlob(buildTextRecord(record), 'text/plain;charset=utf-8', 'playroom-record.txt');
  }

  function frameUrl() {
    var url = new URL('../~step/', window.location.href);
    url.searchParams.set('run', String(state.generation));
    return url.href;
  }

  var loadingTimer;
  function loadGame() {
    window.clearInterval(loadingTimer);
    loadingTimer = window.setInterval(function () {
      if (state.frozen || state.webglMissing || state.lost) window.clearInterval(loadingTimer);
      else updateStatus();
    }, 1000);
    applyIframeSize();
    sizeButtons.forEach(function (button) {
      button.setAttribute('aria-pressed', String(button.dataset.size === viewport));
    });
    iframe.contentWindow.location.replace(frameUrl());
  }

  function restartGame() {
    if (state.actions.length > 0 || state.lost) {
      state.archived.push({ id: state.archived.length + 1, record: currentRecord() });
    }
    state.generation += 1;
    state.queue = Promise.resolve();
    readyWaiters.splice(0).forEach(function (waiter) {
      waiter.reject(new Error('처음부터 다시 시작했어요.'));
    });
    pendingReplies.forEach(function (entry, id) {
      window.clearTimeout(entry.timer);
      pendingReplies.delete(id);
      entry.reject(new Error('처음부터 다시 시작했어요.'));
    });
    var archived = state.archived;
    state.actions = [];
    state.gameSeconds = 0;
    state.currentVisibleText = '';
    state.lastPng = null;
    state.canvasSize = { width: 0, height: 0 };
    state.gameSize = { width: 0, height: 0 };
    state.frozen = false;
    state.manuallyFrozen = false;
    state.loadingSince = Date.now();
    state.loaded = false;
    state.frameHello = false;
    state.webglMissing = false;
    state.lost = null;
    state.inFlightNumber = null;
    state.archived = archived;
    gameWrap.hidden = false;
    webglNotice.hidden = true;
    clearError();
    iframe.style.width = '';
    iframe.style.height = '';
    renderAll();
    setDisabled(Boolean(configError));
    renderButtons();
    loadGame();
    renderAll();
  }

  window.addEventListener('message', function (event) {
    if (event.origin !== window.location.origin) return;
    var message = event.data;
    if (!message || message.kind !== 'playroom-step') return;
    if (String(message.run) !== String(state.generation)) return;
    if (message.type === 'hello') {
      state.frameHello = true;
      if (message.webgl === false) markWebglMissing();
      settleReady();
      return;
    }
    if (message.type === 'state') {
      applyState(message);
      return;
    }
    if (message.type === 'lost') {
      onLost(message);
      return;
    }
    if (message.type === 'frozen' || message.type === 'actionDone') {
      var entry = pendingReplies.get(message.replyId);
      if (entry) {
        window.clearTimeout(entry.timer);
        pendingReplies.delete(message.replyId);
        if (message.ok === false) {
          var error = new Error(message.error || '동작을 보내지 못했어요.');
          if (message.lost) error.lost = true;
          entry.reject(error);
        } else {
          entry.resolve(message);
        }
      }
      if (message.type === 'frozen' && message.ok !== false) applyFrozenResult(message);
      return;
    }
  });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var value = input.value;
    sendAction(value).then(function () {
      if (input.value === value) input.value = '';
    }).catch(function () {});
  });

  freezeButton.addEventListener('click', function () {
    clearError();
    freezeFrame().catch(function (error) {
      if (error && error.message) showError(error.message);
    });
  });

  downloadHtmlButton.addEventListener('click', function () {
    downloadHtmlRecord(currentRecord());
  });
  downloadTextButton.addEventListener('click', function () {
    downloadTextRecord(currentRecord());
  });
  restartButton.addEventListener('click', restartGame);
  sizeButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      viewport = button.dataset.size;
      restartGame();
    });
  });

  window.playroomPlay = {
    send: function (text) {
      return sendAction(text);
    }
  };

  if (configError) {
    showError(configError);
    setDisabled(true);
  } else {
    renderButtons();
  }
  renderAll();
  iframe.addEventListener('load', function () {
    try { postToFrame({ type: 'stateRequest' }); } catch (error) {}
  });
  loadGame();
})();
`;

const PANEL_STYLE = `
:root { color-scheme: light; --line: #999; --soft: #eee; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { display: flex; flex-wrap: wrap; align-items: flex-start; font: 14px/1.4 system-ui, sans-serif; background: #f6f6f6; color: #111; }
#game-wrap { flex: none; width: fit-content; line-height: 0; background: #111; }
#game { border: 0; display: block; background: #111; width: 390px; height: 844px; }
#panel { flex: none; width: 390px; padding: 8px; background: #fff; color: #111; }
button[aria-pressed="true"] { font-weight: bold; }
#panel h2 { font-size: 13px; margin: 8px 0 3px; }
#status { font-weight: 700; margin: 0 0 4px; }
#loss-info { margin: 0 0 4px; font-weight: 700; }
.toolbar, #buttons { display: flex; flex-wrap: wrap; gap: 4px; margin: 3px 0; }
button, input { font: inherit; }
button { padding: 4px 7px; }
form { display: flex; gap: 4px; align-items: center; margin: 4px 0; }
form label { flex: 0 0 auto; }
#action-input { flex: 1 1 auto; min-width: 0; padding: 4px; }
#error { min-height: 1.4em; margin: 4px 0; color: #9b0000; }
.shots { display: flex; gap: 4px; overflow-x: auto; padding-bottom: 4px; }
.shot { margin: 0; flex: 0 0 auto; }
.shot figcaption { font-size: 12px; margin-bottom: 2px; }
.framed { display: grid; grid-template-columns: 14px var(--img-w) 14px; grid-template-rows: 13px var(--img-h) 13px; }
.framed .marks { display: flex; justify-content: space-between; font-size: 8px; line-height: 1; color: #444; user-select: none; }
.framed .marks.x { grid-column: 2; }
.framed .marks.x.top { grid-row: 1; align-items: flex-end; }
.framed .marks.x.bottom { grid-row: 3; align-items: flex-start; }
.framed .marks.y { flex-direction: column; width: 14px; }
.framed .marks.y.left { grid-column: 1; grid-row: 2; align-items: flex-end; }
.framed .marks.y.right { grid-column: 3; grid-row: 2; align-items: flex-start; }
.framed .shot-img { grid-column: 2; grid-row: 2; display: block; width: var(--img-w); height: var(--img-h); image-rendering: pixelated; }
#same { margin: 4px 0; font-weight: 700; }
#visible-text { white-space: pre-wrap; margin: 0; min-height: 1.4em; }
#history { list-style: none; padding: 0; margin: 0; }
#history li { border-top: 1px solid var(--line); padding: 3px 0; }
#history .line { margin: 0; }
#history .seen { margin: 1px 0; color: #444; white-space: pre-wrap; }
#history label { display: flex; gap: 4px; align-items: center; font-size: 12px; }
#history input { flex: 1 1 auto; min-width: 0; padding: 3px; }
#archive-list { padding-left: 18px; }
#webgl-missing { padding: 12px; border: 1px solid #9b0000; font-weight: 700; }
[hidden] { display: none !important; }
`;

/** The panel page at /p/<id>/~play/. */
export function renderPlayPage({ meta, config, configError = null }) {
  const title = meta?.title || '플레이';
  const data = scriptJson({
    meta: {
      title: meta?.title || '',
      created: meta?.created || '',
      expires: meta?.expires || '',
      size: Number(meta?.files?.reduce((total, file) => total + (Number(file.size) || 0), 0)) || 0,
    },
    config,
    configError,
  });
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="data:,">
<style>${PANEL_STYLE}</style>
</head>
<body>
<div id="game-wrap"><iframe id="game" title="게임 화면" scrolling="no"></iframe></div>
<section id="panel" aria-label="단계 조작 패널">
<p id="status" role="status" aria-live="polite">게임을 불러오는 중 · 0초</p>
<p id="loss-info" hidden></p>
<div class="toolbar">
<button id="freeze" type="button">멈추고 시작</button>
<button id="download-html" type="button">기록 받기</button>
<button id="download-text" type="button">글 기록 받기</button>
<button id="restart" type="button">처음부터</button>
</div>
<div class="toolbar" role="group" aria-label="게임 크기를 바꾸고 처음부터 시작">
<button type="button" data-size="390x844">세로 390×844</button>
<button type="button" data-size="844x390">가로 844×390</button>
</div>
<form id="action-form">
<label for="action-input">동작</label>
<input id="action-input" type="text" autocomplete="off" spellcheck="false" placeholder="예: 기다리기 1초">
<button id="send" type="submit">보내기</button>
</form>
<p id="error" role="alert"></p>
<div id="buttons" aria-label="동작 버튼"></div>
<div id="webgl-missing" hidden>WebGL을 쓸 수 없어요. 이 브라우저에서는 게임 화면을 만들 수 없어 빈 게임 화면 대신 이 문구를 보여 드려요.</div>
<h2>마지막 동작 그림</h2>
<p id="same" hidden>화면이 그대로예요</p>
<div id="shots" class="shots">
<figure class="shot"><figcaption>동작 전</figcaption><div id="frame-before"></div></figure>
<figure class="shot"><figcaption>동작 후</figcaption><div id="frame-after"></div></figure>
</div>
<section aria-labelledby="visible-heading">
<h2 id="visible-heading">보이는 글</h2>
<p id="visible-text"></p>
</section>
<section aria-labelledby="history-heading">
<h2 id="history-heading">이전 동작</h2>
<ol id="history"></ol>
</section>
<section id="archive-section" hidden>
<h2>이전 기록</h2>
<ul id="archive-list"></ul>
</section>
</section>
<script type="application/json" id="play-data">${data}</script>
<script>${PANEL_SCRIPT}</script>
</body>
</html>
`;
}

const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

function readTag(html, start) {
  let quote = null;
  for (let index = start + 1; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return { raw: html.slice(start, index + 1), end: index + 1 };
  }
  return null;
}

function scanHtml(html) {
  const tokens = [];
  let index = 0;
  while (index < html.length) {
    const start = html.indexOf('<', index);
    if (start < 0) break;
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<![CDATA[', start)) {
      const end = html.indexOf(']]>', start + 9);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[start + 1] === '!' || html[start + 1] === '?') {
      const tag = readTag(html, start);
      if (!tag) break;
      if (/^<!doctype\b/i.test(tag.raw)) tokens.push({ name: '!doctype', ...tag, start });
      index = tag.end;
      continue;
    }
    const closing = html[start + 1] === '/';
    const nameStart = start + (closing ? 2 : 1);
    if (!/[A-Za-z]/.test(html[nameStart] ?? '')) {
      index = start + 1;
      continue;
    }
    let nameEnd = nameStart;
    while (nameEnd < html.length && /[A-Za-z0-9:-]/.test(html[nameEnd])) nameEnd += 1;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    const tag = readTag(html, start);
    if (!tag) break;
    if (!closing) tokens.push({ name, raw: tag.raw, start, end: tag.end });
    index = tag.end;
    if (!closing && RAW_TEXT_TAGS.has(name) && !/\/\s*>$/.test(tag.raw)) {
      if (name === 'plaintext') break;
      const close = new RegExp(`</${name}\\b[^>]*>`, 'ig');
      close.lastIndex = index;
      const match = close.exec(html);
      index = match ? match.index + match[0].length : html.length;
    }
  }
  return tokens;
}

function findAttribute(raw, wanted) {
  let index = 1;
  while (index < raw.length && !/[\s/>]/.test(raw[index])) index += 1;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index])) index += 1;
    if (index >= raw.length || raw[index] === '>' || raw[index] === '/') break;
    const nameStart = index;
    while (index < raw.length && !/[\s=/>]/.test(raw[index])) index += 1;
    const name = raw.slice(nameStart, index).toLowerCase();
    while (index < raw.length && /\s/.test(raw[index])) index += 1;
    let value = null;
    let valueStart = -1;
    let valueEnd = -1;
    if (raw[index] === '=') {
      index += 1;
      while (index < raw.length && /\s/.test(raw[index])) index += 1;
      const quote = raw[index];
      if (quote === '"' || quote === "'") {
        valueStart = index;
        index += 1;
        const contentStart = index;
        while (index < raw.length && raw[index] !== quote) index += 1;
        value = raw.slice(contentStart, index);
        if (index < raw.length) index += 1;
        valueEnd = index;
      } else {
        valueStart = index;
        while (index < raw.length && !/[\s>]/.test(raw[index])) index += 1;
        valueEnd = index;
        value = raw.slice(valueStart, valueEnd);
      }
    }
    if (name === wanted.toLowerCase()) return { found: true, value, valueStart, valueEnd };
  }
  return { found: false };
}

function resolveBaseHref(href, id) {
  const fallback = `/p/${id}/`;
  if (!href) return fallback;
  try {
    const origin = 'https://example.test';
    const resolved = new URL(href, `${origin}/p/${id}/`);
    if (resolved.origin === origin) return `${resolved.pathname}${resolved.search}${resolved.hash}`;
    return resolved.href;
  } catch {
    return fallback;
  }
}

/** The folder's index.html with our script before every other script and the right base. */
export function renderStepPage(html, { id, config }) {
  const readyAfterMs = config?.readyAfterMs ?? PLAY_LIMITS.readyDefaultMs;
  const configForRuntime = scriptJson({ readyAfterMs, controls: config?.controls || {} });
  const source = STEP_RUNTIME.replace(/<\/script/gi, '<\\/script');
  const script = `<script>(${source})(${configForRuntime});</script>`;
  const tokens = scanHtml(html);
  const head = tokens.find((token) => token.name === 'head');
  const root = tokens.find((token) => token.name === 'html');
  const doctype = tokens.find((token) => token.name === '!doctype');
  let baseToken = null;
  let baseHref = null;
  for (const token of tokens) {
    if (token.name !== 'base') continue;
    const href = findAttribute(token.raw, 'href');
    if (href.found) {
      baseToken = token;
      baseHref = href;
      break;
    }
  }
  const edits = [];
  if (baseToken) {
    const resolved = resolveBaseHref(baseHref.value ?? '', id);
    const replacement = baseHref.valueStart >= 0
      ? `${baseToken.raw.slice(0, baseHref.valueStart)}"${escapeHtml(resolved)}"${baseToken.raw.slice(baseHref.valueEnd)}`
      : `<base href="${escapeHtml(resolved)}">`;
    edits.push({ start: baseToken.start, end: baseToken.end, text: replacement });
  }
  const injection = (baseToken ? '' : `<base href="/p/${id}/">`) + script;
  let insertAt;
  let wrapped = injection;
  if (head) {
    insertAt = head.end;
  } else if (root) {
    insertAt = root.end;
    wrapped = `<head>${injection}</head>`;
  } else if (doctype) {
    insertAt = doctype.end;
    wrapped = `<head>${injection}</head>`;
  } else {
    insertAt = 0;
    wrapped = `<head>${injection}</head>`;
  }
  edits.push({ start: insertAt, end: insertAt, text: wrapped });
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let output = html;
  for (const edit of edits) output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  return output;
}
