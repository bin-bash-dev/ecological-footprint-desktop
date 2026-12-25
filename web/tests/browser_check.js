/* 浏览器检查：按 prepare_frontend.py 的约定暂存页面，用本机 Edge 走完 http:// 与 file:// 交互并截图。
   用法：node web/tests/browser_check.js */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { launch, sleep } = require('./support/edge.js');
const probe = require('./support/page_probe.js');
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
const BAR_FITS = '[...document.querySelectorAll("#bar .control, #bar select")].every((node) => { const r = node.getBoundingClientRect(); return r.width > 40 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && (node.tagName === "SELECT" || node.scrollWidth <= node.clientWidth + 1); })';
const FIXTURE_CLIPS = '/courseware/fixture-footprint/clips/';
const FORWARD = 'clips/slide-002-group-001-forward.webm';
const REVERSE = 'clips/slide-002-group-001-reverse.webm';

async function main() {
  const browser = await launch();
  const staged = stage();
  const overrides = new Map();
  const { server, origin } = await serve(stagedBody(overrides));
  const passed = [];
  try {
    const tab = await browser.openPage();
    await probe.install(tab);
    const LIGHT = [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' }];
    await tab.setMedia(LIGHT);
    const shot = (name) => tab.screenshot(path.join(artifactsDir, name + '.png'));
    const position = () => tab.evaluate(POSITION);
    const text = (selector) => tab.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
    const home = async (base = origin) => { await tab.goto('about:blank'); await tab.goto(base + '/index.html'); };
    const openDeck = async (selector) => { await tab.click(selector); await tab.waitFor(DECK_READY); };
    const reach = (expected) => tab.waitFor(`${POSITION} === ${JSON.stringify(expected)}`);
    // 播放中回退后步数文字可能与播放前相同，还要等画布换回静态画面
    const settled = () => tab.waitFor('document.querySelector("#position").textContent.endsWith(document.querySelector("#steps-text").textContent) && __probe.paints.at(-1).layers.at(-1)?.kind === "frame"');
    const layers = () => tab.evaluate('__probe.paints.filter((paint) => !paint.loading).map((paint) => paint.layers)');
    const videoTimes = async (file) => (await layers()).flat().filter((layer) => layer.file === file).map((layer) => layer.timeMs);
    const pressDuring = (file, minMs, code) => tab.evaluate(`__probe.pressDuring(${JSON.stringify(file)}, ${minMs}, ${JSON.stringify(code)})`);
    const pickDeck = (id) => tab.evaluate(`(() => { const s = document.querySelector('#deck-select'); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change')); })()`);
    const errorShown = () => tab.waitFor('!document.querySelector("#stage-error").hidden');
    const check = async (name, body) => {
      try {
        await body();
        passed.push(name);
        console.log('✔ ' + name);
      } catch (error) {
        console.error('BROWSER_FAILURE', name, await tab.evaluate('JSON.stringify({position:document.querySelector("#position").textContent,paints:window.__probe.paints.slice(-5),videos:Array.from(document.querySelectorAll("video")).map(v=>({src:v.src,time:v.currentTime,duration:v.duration,paused:v.paused,ready:v.readyState}))})'));
        await shot('failure-' + name.replace(/[^a-zA-Z0-9_-]+/g, '-'));
        throw error;
      }
    };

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
        assert.ok(await tab.evaluate(BAR_FITS), '控制栏没有溢出');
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
      await tab.press('ArrowLeft'); await reach('2|步骤 1 / 2'); await settled();
      await tab.press('Backspace'); await reach('2|步骤 0 / 2'); await settled();
      await tab.press('Backspace'); await reach('1|本页无动画');
      await tab.press('End'); await reach('3|步骤 0 / 1');
      await tab.press('ArrowLeft'); await reach('2|步骤 2 / 2');
      await tab.press('Home'); await reach('1|本页无动画');
    });

    await check('鼠标：点画面前进，控制栏不穿透，点击按钮后空格仍是下一步', async () => {
      await tab.waitFor('document.querySelector("#loading").hidden');
      await tab.click('#screen'); await reach('2|步骤 0 / 2'); await sleep(600);
      await tab.click('#steps'); await tab.click('#pips');
      await sleep(100);
      assert.equal(await position(), '2|步骤 0 / 2');
      await tab.click('#next'); await sleep(100);
      await tab.click('#next'); await sleep(100);
      await reach('2|步骤 1 / 2');
      await tab.click('#previous'); await reach('2|步骤 0 / 2'); await settled();
      await tab.press('Space'); await reach('2|步骤 1 / 2');
      await tab.press('Home');
    });

    await check('键盘聚焦按钮时空格只触发该按钮，焦点可见', async () => {
      await tab.evaluate('document.querySelector("#exit").focus()');
      await tab.press('Tab');
      assert.equal(await tab.evaluate('document.activeElement.id'), 'deck-select');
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
      assert.equal(await tab.evaluate('document.querySelector("#deck-select").selectedOptions[0].textContent'), '示例课件：生态承载力');
    });

    await check('减少动态效果：步骤保留，不播放视频', async () => {
      await tab.setMedia([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
      await home(); await openDeck(FIRST_DECK);
      await tab.press('Space'); await settled();
      assert.equal(await position(), '2|步骤 0 / 2');
      await tab.press('Space'); await settled();
      assert.equal(await position(), '2|步骤 1 / 2');
      await tab.press('Space'); await settled();
      assert.equal(await position(), '2|步骤 2 / 2');
      await tab.press('ArrowLeft'); await settled();
      assert.equal(await position(), '2|步骤 1 / 2');
      assert.ok((await layers()).flat().every((layer) => layer.kind === 'frame' && layer.opacity === 1));
      await tab.setMedia(LIGHT);
    });

    await check('画面缺失：到达处停止并报错，重新载入后继续', async () => {
      const missing = '/courseware/fixture-footprint/frames/slide-002-003.webp';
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
      await tab.click('#retry'); await tab.waitFor('document.querySelector("#stage-error-file").textContent.startsWith("仍然无法使用")');
      overrides.delete(missing);
      await tab.click('#retry'); await tab.waitFor('document.querySelector("#stage-error").hidden');
      await tab.press('Space'); await reach('2|步骤 1 / 2');
    });

    await check('正放、倒放与播放中回退：画面连续，没有空白', async () => {
      await home(); await openDeck(FIRST_DECK);
      await tab.press('Space'); await reach('2|步骤 0 / 2'); await settled();
      await tab.evaluate('__probe.startCapture()');
      await tab.press('Space'); await reach('2|步骤 1 / 2'); await settled();
      const forwardTimes = await videoTimes(FORWARD);
      assert.ok(forwardTimes[0] < 100 && forwardTimes.at(-1) > 1600, '正放从头到尾：' + forwardTimes[0] + ' → ' + forwardTimes.at(-1));
      assert.deepEqual(forwardTimes, forwardTimes.slice().sort((a, b) => a - b));
      await tab.press('ArrowLeft'); await reach('2|步骤 0 / 2'); await settled();
      const reverseTimes = await videoTimes(REVERSE);
      assert.ok(reverseTimes[0] < 100 && reverseTimes.at(-1) > 1600, '倒放从头到尾：' + reverseTimes[0] + ' → ' + reverseTimes.at(-1));
      assert.equal((await layers()).at(-1)[0].file, 'frames/slide-002-000.webp');
      await tab.evaluate('__probe.startCapture()');
      await tab.press('Space');
      const pressed = await pressDuring(FORWARD, 800, 'ArrowLeft');
      await shot('player-reversing-1366x768');
      await settled();
      assert.equal(await position(), '2|步骤 0 / 2');
      const painted = await layers();
      const firstReverse = painted.findIndex((paint) => paint[0].file === REVERSE);
      assert.ok(Math.abs(painted[firstReverse][0].timeMs - (1700 - pressed.timeMs)) < 100, '从对应位置倒放');
      assert.ok(painted.slice(pressed.paintIndex, firstReverse).every((paint) => paint[0].file === FORWARD), '倒放首帧就绪前保持正放画面');
      assert.ok(await tab.evaluate(`__probe.paintDifference(${firstReverse - 1}, ${firstReverse})`) < 4, '换向时画面没有跳变');
      assert.ok(painted.every((paint) => paint.length === 1 && paint[0].ready !== false), '没有空白绘制');
      await tab.evaluate('__probe.stopCapture()');
    });

    await check('倒放途中下一步回到本组终点，再回退收束到起点', async () => {
      await tab.press('Space'); await pressDuring(FORWARD, 600, 'ArrowLeft');
      await pressDuring(REVERSE, 1200, 'Space');
      assert.equal(await position(), '2|步骤 1 / 2');
      await settled(); await sleep(1200);
      assert.equal(await position(), '2|步骤 1 / 2', '旧视频的结束通知没有改变步骤');
      assert.deepEqual(await tab.evaluate('__probe.activeVideos()'), []);
      await tab.press('ArrowLeft'); await pressDuring(REVERSE, 300, 'ArrowLeft'); await settled();
      assert.equal(await position(), '2|步骤 0 / 2');
    });

    await check('放映页切换课件：停止视频，从目标课件第一页开始', async () => {
      await tab.press('Space'); await pressDuring(FORWARD, 300, 'ArrowLeft'); await pressDuring(REVERSE, 1450, 'KeyA');
      await pickDeck('fixture-capacity');
      assert.deepEqual(await tab.evaluate('__probe.activeVideos()'), []);
      await tab.waitFor(DECK_READY);
      assert.equal(await position(), '1|本页无动画');
      assert.equal(await tab.evaluate('document.querySelector("#auto").getAttribute("aria-pressed")'), 'false');
      assert.equal(await tab.evaluate('document.title'), '示例课件：生态承载力 · 生态足迹课堂');
      await tab.evaluate('__probe.paints.length = 0'); await sleep(2000);
      assert.equal(await position(), '1|本页无动画');
      assert.ok((await layers()).flat().every((layer) => layer.kind === 'frame'));
      await tab.press('KeyF'); await tab.waitFor('Boolean(document.fullscreenElement)');
      await tab.press('Space'); await settled();
      await pickDeck('fixture-footprint'); await tab.waitFor(DECK_READY);
      assert.equal(await position(), '1|本页无动画', '不保留之前的位置');
      assert.ok(await tab.evaluate('Boolean(document.fullscreenElement)'), '切换时保持全屏');
      await tab.press('KeyF'); await tab.waitFor('!document.fullscreenElement');
      await pickDeck('fixture-capacity'); await pickDeck('fixture-footprint'); await tab.waitFor(DECK_READY);
      await tab.press('Space'); await reach('2|步骤 0 / 2');
      await sleep(400); await tab.press('Escape');
      await tab.waitFor('!document.querySelector("#home").hidden');
      assert.match(await tab.evaluate('document.activeElement.getAttribute("aria-label")'), /什么是生态足迹/, '焦点回到当前课件的按钮');
    });

    await check('没有视频的课件仍按画面淡入放映', async () => {
      await openDeck(SECOND_DECK);
      await tab.press('Space'); await settled();
      await tab.evaluate('__probe.paints.length = 0');
      await tab.press('Space'); await reach('2|步骤 1 / 1'); await settled();
      const fading = (await layers()).flat().filter((layer) => layer.opacity < 1);
      assert.ok(fading.length > 3 && fading.every((layer) => layer.kind === 'frame'));
    });

    const clipBytes = (name) => fs.readFileSync(path.join(stageDir, FIXTURE_CLIPS, name));
    const corrupted = () => { const bytes = clipBytes('slide-002-group-001-forward.webm'); bytes.fill(0xff, Math.round(bytes.length * 0.3), Math.round(bytes.length * 0.9)); return bytes; };
    for (const [name, body, expected, listed] of [
      ['缺失', () => null, /^第 2 页第 1 步的视频无法载入$/, true],
      ['时长不符', () => clipBytes('slide-002-group-002-forward.webm'), /^第 2 页第 1 步的视频时长不符$/, true],
      ['内容损坏', corrupted, /^第 2 页第 1 步的视频(无法解码|无法载入|时长不符|播放中断)$/, false]
    ]) {
      await check('正放视频' + name + '：停止并报错，不改用静态画面，修复后继续', async () => {
        const file = FIXTURE_CLIPS + 'slide-002-group-001-forward.webm';
        overrides.set(file, body());
        await home(); await openDeck(FIRST_DECK);
        if (listed) assert.match(await text('#notice'), /1 段视频无法使用/);
        await tab.press('KeyA'); await errorShown();
        assert.match(await text('#stage-error-title'), expected);
        assert.equal(await position(), '2|步骤 0 / 2');
        assert.equal(await tab.evaluate('document.querySelector("#auto").getAttribute("aria-pressed")'), 'false');
        if (name === '缺失') await shot('player-missing-clip-1366x768');
        await tab.press('Space'); await errorShown();
        assert.equal(await position(), '2|步骤 0 / 2', '不能跳过');
        assert.ok((await layers()).flat().every((layer) => layer.file !== 'frames/slide-002-003.webp'), '没有显示终点画面');
        overrides.delete(file);
        await tab.click('#retry'); await tab.waitFor('document.querySelector("#stage-error").hidden');
        await tab.press('Space'); await reach('2|步骤 1 / 2'); await settled();
      });
    }

    await check('倒放视频缺失：回退时停在原处报错', async () => {
      const file = FIXTURE_CLIPS + 'slide-002-group-001-reverse.webm';
      overrides.set(file, null);
      await home(); await openDeck(FIRST_DECK);
      await tab.press('Space'); await settled(); await tab.press('Space'); await reach('2|步骤 1 / 2'); await settled();
      await tab.press('ArrowLeft'); await errorShown();
      assert.equal(await text('#stage-error-title'), '第 2 页第 1 步的倒放视频无法载入');
      assert.equal(await position(), '2|步骤 1 / 2');
      overrides.clear();
    });

    await check('最小窗口 960x600 下控制栏完整', async () => {
      await tab.setViewport(960, 600);
      await home(); await openDeck(FIRST_DECK);
      assert.ok(await tab.evaluate(BAR_FITS));
      await shot('player-960x600');
      await tab.setViewport(1366, 768);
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
