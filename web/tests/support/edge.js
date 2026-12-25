/* 通过 DevTools 协议驱动本机 Edge；只供生成 fixture 与浏览器检查使用，没有 npm 依赖。 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EDGE_PATHS = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean);
// 固定目录可重复使用，避免每次运行留下新的浏览器配置
const PROFILE_DIR = path.join(os.tmpdir(), 'ef-desktop-edge-profile');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, description, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(40);
  }
  throw new Error('等待超时：' + description);
}

async function launch() {
  const executable = EDGE_PATHS.find((candidate) => fs.existsSync(candidate));
  if (!executable) throw new Error('没有找到 Edge，可用 EDGE_PATH 指定');
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const portFile = path.join(PROFILE_DIR, 'DevToolsActivePort');
  if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
  const child = spawn(executable, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE_DIR, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--allow-file-access-from-files=false', 'about:blank'], { stdio: 'ignore' });
  const endpoint = await until(() => {
    const lines = fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/) : [];
    return lines.length === 2 && 'ws://127.0.0.1:' + lines[0] + lines[1];
  }, 'Edge 启动').catch((error) => { child.kill(); throw error; });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let nextId = 0;
  const pending = new Map();
  const listeners = [];
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) { listeners.forEach((listener) => listener(message)); return; }
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
  };
  // Edge 意外退出时让等待中的调用失败，否则脚本会一直挂起
  socket.onclose = () => {
    pending.forEach(({ reject }) => reject(new Error('Edge 连接已断开')));
    pending.clear();
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, { resolve, reject });
    socket.send(JSON.stringify({ id: nextId, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return {
    openPage: () => openPage(send, listeners),
    async close() {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      await send('Browser.close').catch(() => {});
      await Promise.race([exited, sleep(5000)]);
      socket.close();
    }
  };
}

async function openPage(send, listeners) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  const problems = [], requests = [];
  listeners.push((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.exceptionThrown') problems.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url);
  });
  await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable'].map((method) => call(method)));

  async function evaluate(expression) {
    const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  const waitFor = (expression, timeoutMs) => until(() => evaluate(expression).catch(() => false), expression, timeoutMs);
  const KEY_CODES = { Space: 32, ArrowRight: 39, ArrowLeft: 37, Backspace: 8, Home: 36, End: 35, KeyF: 70, KeyA: 65, Escape: 27, Tab: 9, Enter: 13 };

  return {
    call, evaluate, waitFor, problems, requests,
    setViewport: (width, height) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
    setMedia: (features) => call('Emulation.setEmulatedMedia', { features }),
    async goto(url) {
      await call('Page.navigate', { url });
      await waitFor('document.readyState === "complete"');
    },
    async press(code) {
      const text = code === 'Space' ? ' ' : code === 'Enter' ? '\r' : undefined;
      const key = code === 'Space' ? ' ' : code.startsWith('Key') ? code.slice(3).toLowerCase() : code;
      const base = { code, key, windowsVirtualKeyCode: KEY_CODES[code] };
      await call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    },
    async click(selector) {
      const point = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    },
    async screenshot(file, format = 'png', quality) {
      const { data } = await call('Page.captureScreenshot', { format, ...(quality ? { quality } : {}) });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    }
  };
}

module.exports = { launch, sleep };
