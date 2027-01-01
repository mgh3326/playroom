// Headless Chrome through the DevTools protocol, with no downloaded packages.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME_PATHS = [
  process.env.CHROME,
  process.env.GOOGLE_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
].filter(Boolean);

export const chromePath = () => CHROME_PATHS.find((path) => existsSync(path)) ?? null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens one page target. Call close() in after(). */
export async function launchChrome({ width = 390, height = 844, extraArgs = [] } = {}) {
  const executable = chromePath();
  if (!executable) throw new Error('Chrome was not found');
  const profile = await mkdtemp(join(tmpdir(), 'playroom-chrome-'));
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-dev-shm-usage',
    '--no-sandbox',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    `--window-size=${width},${height}`,
    'about:blank',
    ...extraArgs,
  ];
  let child;
  let exited;
  let cdp;

  async function stop() {
    cdp?.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      await exited;
      clearTimeout(timer);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }

  try {
    child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    exited = new Promise((resolve) => child.once('close', resolve));
    let stderr = '';
    let browserWs = null;
    const started = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${stderr.slice(-800)}`)), 30000);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (match && !browserWs) {
          browserWs = match[1];
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        if (!browserWs) {
          clearTimeout(timer);
          reject(new Error(`Chrome exited (${code}): ${stderr.slice(-800)}`));
        }
      });
    });
    await started;
    const browserUrl = new URL(browserWs);
    let target = null;
    for (let tries = 0; tries < 50 && !target; tries += 1) {
      const list = await fetch(`http://${browserUrl.host}/json/list`).then((response) => response.json());
      target = list.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl);
      if (!target) await sleep(100);
    }
    if (!target) {
      throw new Error('Chrome did not list a page target');
    }
    cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    return { cdp, child, profile, close: stop, browserPort: Number(browserUrl.port) };
  } catch (error) {
    await stop();
    throw error;
  }
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const listeners = new Map();
    let nextId = 1;
    ws.addEventListener('open', () => {
      const cdp = {
        async send(method, params = {}) {
          if (ws.readyState !== WebSocket.OPEN) throw new Error('CDP connection closed');
          const id = nextId;
          nextId += 1;
          return new Promise((resolveSend, rejectSend) => {
            pending.set(id, { resolve: resolveSend, reject: rejectSend, method });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        on(method, handler) {
          if (!listeners.has(method)) listeners.set(method, new Set());
          listeners.get(method).add(handler);
          return () => listeners.get(method)?.delete(handler);
        },
        once(method, timeoutMs = 15000) {
          return new Promise((resolveOnce, rejectOnce) => {
            const timer = setTimeout(() => {
              off();
              rejectOnce(new Error(`CDP event timed out: ${method}`));
            }, timeoutMs);
            const off = cdp.on(method, (params) => {
              clearTimeout(timer);
              off();
              resolveOnce(params);
            });
          });
        },
        async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
          const answer = await cdp.send('Runtime.evaluate', {
            expression,
            awaitPromise,
            returnByValue,
            userGesture: true,
          });
          if (answer.exceptionDetails) {
            const details = answer.exceptionDetails;
            throw new Error(details.exception?.description || details.text || 'evaluation failed');
          }
          return answer.result?.value;
        },
        async navigate(url, timeoutMs = 20000) {
          const loaded = cdp.once('Page.loadEventFired', timeoutMs);
          await cdp.send('Page.navigate', { url });
          await loaded;
        },
        async screenshot(path) {
          const answer = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
          const { writeFile } = await import('node:fs/promises');
          await writeFile(path, Buffer.from(answer.data, 'base64'));
        },
        async setDownloadPath(path) {
          await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: path }).catch(async () => {
            await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path });
          });
        },
        close() {
          try { ws.close(); } catch {}
        },
      };
      ws.addEventListener('message', (event) => {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.id) {
          const entry = pending.get(message.id);
          if (!entry) return;
          pending.delete(message.id);
          if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
          else entry.resolve(message.result);
          return;
        }
        const handlers = listeners.get(message.method);
        if (handlers) {
          for (const handler of [...handlers]) {
            try { handler(message.params); } catch {}
          }
        }
      });
      resolve(cdp);
    });
    function fail(error) {
      reject(error);
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    }
    ws.addEventListener('error', fail);
    ws.addEventListener('close', () => fail(new Error('CDP connection closed')));
  });
}
