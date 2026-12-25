/* 浏览器检查：按 prepare_frontend.py 的约定暂存页面，用本机 Edge 走完 http:// 与 file:// 交互并截图。
   用法：node web/tests/browser_check.js */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { launch, sleep } = require('./support/edge.js');
const { serve } = require('./support/static_server.js');

const webDir = path.join(__dirname, '..');
const calculatorDir = path.join(webDir, '../upstream/ecological-footprint/calculator');
const artifactsDir = path.join(__dirname, 'artifacts');
const stageDir = path.join(os.tmpdir(), 'ef-desktop-stage');

function filesUnder(dir, skip = []) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (skip.includes(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function stage() {
  const staged = [];
  const copy = (from, target) => {
    const to = path.join(stageDir, target);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    staged.push(to);
  };
  filesUnder(webDir, ['tests']).forEach((file) => copy(file, path.relative(webDir, file)));
  filesUnder(path.join(__dirname, 'fixture')).forEach((file) => copy(file, path.relative(path.join(__dirname, 'fixture'), file)));
  filesUnder(calculatorDir, ['tests', 'screenshots', 'data']).forEach((file) => copy(file, path.join('calculator', path.relative(calculatorDir, file))));
  const calculatorPage = path.join(stageDir, 'calculator/index.html');
  const html = fs.readFileSync(calculatorPage, 'utf8');
  fs.writeFileSync(calculatorPage, html
    .replace('</head>', '<link rel="stylesheet" href="../desktop-bridge.css">\n</head>')
    .replace('</body>', '<script src="../desktop-bridge.js"></script>\n</body>'));
  return staged;
}

/** 逐个删除本次暂存的文件，再移除已空的目录；不做递归删除。 */
function unstage(staged) {
  staged.forEach((file) => fs.unlinkSync(file));
  const dirs = new Set();
  staged.forEach((file) => { for (let dir = path.dirname(file); dir.startsWith(stageDir); dir = path.dirname(dir)) dirs.add(dir); });
  Array.from(dirs).sort((a, b) => b.length - a.length).forEach((dir) => { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); });
}

/** overrides：路径 → 响应正文；null 表示返回 404。 */
const stagedBody = (overrides) => (pathname) => {
  if (overrides.has(pathname)) return overrides.get(pathname);
  const file = pathname.startsWith('/upstream/') ? path.join(calculatorDir, pathname.slice(10)) : path.join(stageDir, pathname);
  return fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file) : null;
};

const POSITION = '(document.querySelector("#page-select").value + "|" + document.querySelector("#steps-text").textContent)';
const DECK_READY = '!document.querySelector("#player").hidden && !document.querySelector("#player").classList.contains("is-loading")';
const FIRST_DECK = '.deck:nth-child(1) .deck-open';
const SECOND_DECK = '.deck:nth-child(2) .deck-open';
const NO_OVERFLOW = 'document.documentElement.scrollWidth <= innerWidth';

async function main() {
  const browser = await launch();
  const staged = stage();
  const overrides = new Map();
  const { server, origin } = await serve(stagedBody(overrides));
  const passed = [];
  try {
    const tab = await browser.openPage();
    const LIGHT = [{ name: 'prefers-color-scheme', value: 'light' }];
    await tab.setMedia(LIGHT);
    const shot = (name) => tab.screenshot(path.join(artifactsDir, name + '.png'));
    const position = () => tab.evaluate(POSITION);
    const text = (selector) => tab.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
    const home = async (base = origin) => { await tab.goto('about:blank'); await tab.goto(base + '/index.html'); };
    const openDeck = async (selector) => { await tab.click(selector); await tab.waitFor(DECK_READY); };
    const reach = (expected) => tab.waitFor(`${POSITION} === ${JSON.stringify(expected)}`);
    const settled = () => tab.waitFor('document.querySelector("#position").textContent.endsWith(document.querySelector("#steps-text").textContent)');
    const check = async (name, body) => { await body(); passed.push(name); console.log('✔ ' + name); };

    for (const [width, height] of [[1366, 768], [1920, 1080]]) {
      const size = width + 'x' + height;
      await check('目录与放映版式 ' + size, async () => {
        await tab.setViewport(width, height);
        await home();
        await tab.waitFor('[...document.images].every((image) => image.complete && image.naturalWidth)');
        assert.equal(await tab.evaluate('document.querySelectorAll(".deck").length'), 2);
        assert.equal(await text('#build-info'), '版本 1.0.0-r1');
        assert.ok(await tab.evaluate(NO_OVERFLOW));
        assert.ok(await tab.evaluate('document.documentElement.scrollHeight <= innerHeight'), '目录一屏内可见');
        await shot('home-' + size);
        await openDeck(FIRST_DECK);
        await tab.press('End'); await tab.press('Home'); await tab.press('ArrowRight');
        await reach('2|步骤 0 / 2');
        await tab.press('ArrowRight'); await tab.press('ArrowRight');
        await sleep(700);
        await tab.press('ArrowRight'); await sleep(100); await tab.press('ArrowRight');
        await settled();
        assert.ok(await tab.evaluate('[...document.querySelectorAll("#bar .control, #page-select")].every((node) => { const r = node.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && node.scrollWidth <= node.clientWidth + 1; })'), '控制栏没有溢出');
        await shot('player-' + size);
      });
    }

    await tab.setViewport(1366, 768);
    await check('键盘：空格、方向键、Backspace、Home、End', async () => {
      await home(); await openDeck(FIRST_DECK);
      assert.equal(await position(), '1|本页无动画');
      await tab.press('Space'); await reach('2|步骤 0 / 2'); await sleep(600);
      await tab.press('Space'); await sleep(300);
      assert.equal(await position(), '2|步骤 1 / 2');
      await sleep(1700); await settled();
      assert.equal(await position(), '2|步骤 1 / 2', '一组播完后等待');
      await tab.press('Space'); await sleep(500);
      await tab.press('ArrowLeft'); await reach('2|步骤 1 / 2');
      await tab.press('Backspace'); await reach('2|步骤 0 / 2');
      await tab.press('Backspace'); await reach('1|本页无动画');
      await tab.press('End'); await reach('3|步骤 0 / 1');
      await tab.press('ArrowLeft'); await reach('2|步骤 2 / 2');
      await tab.press('Home'); await reach('1|本页无动画');
    });

    await check('鼠标：点画面前进，控制栏不穿透，点击按钮后空格仍是下一步', async () => {
      await tab.click('#screen'); await reach('2|步骤 0 / 2'); await sleep(600);
      await tab.click('#bar-title'); await tab.click('#steps');
      await sleep(100);
      assert.equal(await position(), '2|步骤 0 / 2');
      await tab.click('#next'); await sleep(100); await tab.click('#next'); await settled();
      assert.equal(await position(), '2|步骤 1 / 2', '按钮点击只触发一次');
      await tab.click('#previous'); await reach('2|步骤 0 / 2');
      await tab.press('Space'); await reach('2|步骤 1 / 2');
      await tab.press('Home');
    });

    await check('键盘聚焦按钮时空格只触发该按钮，焦点可见', async () => {
      await tab.evaluate('document.querySelector("#exit").focus()');
      await tab.press('Tab'); await tab.press('Tab');
      assert.equal(await tab.evaluate('document.activeElement.id'), 'page-select');
      await tab.press('Tab');
      assert.equal(await tab.evaluate('document.activeElement.id'), 'next');
      assert.equal(await tab.evaluate('getComputedStyle(document.activeElement).outlineStyle'), 'solid');
      await shot('player-keyboard-focus-1366x768');
      await tab.press('Space'); await reach('2|步骤 0 / 2'); await sleep(600);
      assert.equal(await position(), '2|步骤 0 / 2');
      await tab.press('Home');
    });

    await check('跳页选择', async () => {
      await tab.evaluate('(() => { const s = document.querySelector("#page-select"); s.value = "3"; s.dispatchEvent(new Event("change")); })()');
      await reach('3|步骤 0 / 1');
      await tab.press('Home');
    });

    await check('自动播放到末尾后关闭', async () => {
      await tab.press('KeyA');
      assert.equal(await tab.evaluate('document.querySelector("#auto").getAttribute("aria-pressed")'), 'true');
      await tab.waitFor(`${POSITION} === '3|步骤 1 / 1' && document.querySelector('#auto').getAttribute('aria-pressed') === 'false'`, 30000);
      await tab.press('Space');
      assert.equal(await text('#notice'), '已经是最后一步');
    });

    await check('窗口失焦停止自动播放', async () => {
      await tab.press('Home'); await tab.press('KeyA'); await reach('2|步骤 1 / 2');
      await tab.evaluate('window.dispatchEvent(new Event("blur"))');
      assert.equal(await tab.evaluate('document.querySelector("#auto").getAttribute("aria-pressed")'), 'false');
      assert.match(await text('#notice'), /失去焦点/);
      await sleep(2000);
      assert.equal(await position(), '2|步骤 1 / 2');
    });

    await check('全屏：F 进入、控制栏自动隐藏、Esc 先退全屏再回目录', async () => {
      await tab.press('KeyF'); await tab.waitFor('Boolean(document.fullscreenElement)');
      await sleep(3000);
      assert.ok(await tab.evaluate('document.querySelector("#bar").getBoundingClientRect().top >= innerHeight'), '控制栏已收起');
      await shot('player-fullscreen');
      await tab.press('Escape'); await tab.waitFor('!document.fullscreenElement');
      assert.equal(await tab.evaluate('document.querySelector("#player").hidden'), false);
      await sleep(400);
      await tab.press('Escape'); await tab.waitFor('!document.querySelector("#home").hidden');
      assert.ok(await tab.evaluate('document.activeElement.classList.contains("deck-open")'), '焦点回到原按钮');
      await openDeck(SECOND_DECK);
      assert.equal(await text('#bar-title'), '示例课件：生态承载力');
    });

    await check('减少动态效果：步骤保留，没有淡入', async () => {
      await tab.setMedia([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
      await home(); await openDeck(FIRST_DECK);
      await tab.press('Space'); await settled();
      assert.equal(await position(), '2|步骤 0 / 2');
      await tab.press('Space'); await tab.press('Space'); await settled();
      assert.equal(await position(), '2|步骤 1 / 2');
      await tab.setMedia(LIGHT);
    });

    await check('画面缺失：到达处停止并报错，重新载入后继续', async () => {
      const missing = '/courseware/fixture-footprint/frames/slide-002-002.webp';
      overrides.set(missing, null);
      await home(); await openDeck(FIRST_DECK);
      assert.match(await text('#notice'), /缺少 1 张画面/);
      await tab.press('KeyA');
      await tab.waitFor('!document.querySelector("#stage-error").hidden');
      assert.equal(await text('#stage-error-title'), '第 2 页第 1 步的画面无法载入');
      assert.equal(await tab.evaluate('document.querySelector("#auto").getAttribute("aria-pressed")'), 'false');
      await shot('player-missing-frame-1366x768');
      await tab.press('Space');
      assert.equal(await position(), '2|步骤 0 / 2');
      await tab.click('#retry'); await tab.waitFor('document.querySelector("#stage-error-file").textContent.startsWith("仍然无法载入")');
      overrides.delete(missing);
      await tab.click('#retry'); await tab.waitFor('document.querySelector("#stage-error").hidden');
      await tab.press('Space'); await reach('2|步骤 1 / 2');
    });

    await check('清单、目录与版本缺失时有明确状态', async () => {
      overrides.set('/courseware/fixture-footprint/manifest.js', null);
      await home(); await tab.click(FIRST_DECK);
      await tab.waitFor('!document.querySelector("#home-alert").hidden');
      assert.match(await text('#home-alert'), /打不开。课件清单无法载入/);
      await shot('home-manifest-missing-1366x768');
      overrides.clear();
      await openDeck(FIRST_DECK);
      overrides.set('/courseware/catalog.js', null).set('/desktop-version.js', null);
      await home();
      assert.equal(await text('.deck-empty-title'), '没有找到课件目录');
      assert.equal(await text('#build-info'), '版本信息缺失');
      await shot('home-catalog-missing-1366x768');
      overrides.clear();
      overrides.set('/courseware/catalog.js', 'window.EFDesktop = window.EFDesktop || {}; EFDesktop.catalog = { schema: 1, decks: [] };');
      await home();
      assert.equal(await text('.deck-empty-title'), '目录里还没有课件');
      overrides.clear();
    });

    for (const [width, height] of [[1366, 768], [1920, 1080]]) {
      const size = width + 'x' + height;
      await check('计算器返回入口 ' + size, async () => {
        await tab.setViewport(width, height);
        await tab.goto(origin + '/upstream/index.html'); await sleep(400);
        const calculator = '(() => ({ tab: location.hash, panels: document.querySelectorAll("main .page").length, text: document.querySelector("#main").innerText }))()';
        const headerHeight = 'document.querySelector("#app-header").offsetHeight';
        const before = await tab.evaluate(calculator), headerBefore = await tab.evaluate(headerHeight);
        await shot('calculator-before-' + size);
        await home(); await tab.click('#open-calculator');
        await tab.waitFor('document.querySelector("#ef-desktop-return")'); await sleep(400);
        assert.deepEqual(await tab.evaluate(calculator), before, '计算器内容与上游一致');
        assert.ok(await tab.evaluate(headerHeight) <= headerBefore, '返回入口没有让顶栏折行');
        assert.ok(await tab.evaluate(NO_OVERFLOW));
        assert.ok(await tab.evaluate('Math.abs(parseFloat(document.documentElement.style.getPropertyValue("--header-h")) - document.querySelector("#app-header").offsetHeight) < 1'), '顶栏高度已重新测量');
        await shot('calculator-after-' + size);
        await tab.call('Emulation.setEmulatedMedia', { media: 'print' });
        assert.equal(await tab.evaluate('getComputedStyle(document.querySelector("#ef-desktop-return")).display'), 'none');
        await tab.call('Emulation.setEmulatedMedia', { media: '', features: LIGHT });
        await tab.click('#ef-desktop-return'); await tab.waitFor('document.querySelectorAll(".deck").length === 2');
      });
    }

    await tab.setViewport(1366, 768);
    await check('深色主题目录', async () => {
      await tab.setMedia([{ name: 'prefers-color-scheme', value: 'dark' }]);
      await home(); await sleep(200); await shot('home-dark-1366x768');
      await tab.setMedia(LIGHT);
    });

    await check('file:// 下目录、放映与计算器往返', async () => {
      await home(pathToFileURL(stageDir).href); await openDeck(FIRST_DECK);
      await tab.press('Space'); await sleep(600); await tab.press('Space'); await sleep(2000);
      assert.equal(await position(), '2|步骤 1 / 2');
      await tab.press('Escape'); await tab.click('#open-calculator');
      await tab.waitFor('document.querySelector("#ef-desktop-return")');
      await tab.click('#ef-desktop-return'); await tab.waitFor('document.querySelectorAll(".deck").length === 2');
    });

    await check('没有脚本异常，没有外部请求', async () => {
      assert.deepEqual(tab.problems, []);
      const external = tab.requests.filter((url) => !url.startsWith(origin) && !/^(file|data|blob|about):/.test(url));
      assert.deepEqual(external, []);
    });
    console.log(passed.length + ' 项浏览器检查通过');
  } finally {
    await browser.close();
    server.close();
    unstage(staged);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
