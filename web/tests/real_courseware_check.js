/* 真实课件验收：直接打开 build/frontend 的最终产物，用本机 Edge 把两套课件走到末页并截图。
   先运行 scripts/prepare_frontend.py，再运行 node web/tests/real_courseware_check.js；任何一项失败都以非零码退出。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { listFrames, validateManifest } = require('../courseware_player.js');
const { launch } = require('./support/edge.js');
const { serve } = require('./support/static_server.js');

const webDir = path.join(__dirname, '..');
const frontendDir = path.join(webDir, '../build/frontend');
const artifactsDir = path.join(__dirname, 'artifacts');
const WEB_SOURCES = ['index.html', 'app.css', 'app.js', 'courseware_player.js', 'desktop-bridge.css', 'desktop-bridge.js'];
const EXPECTED = [
  { id: 'ecological-footprint-cases', slides: 4, groups: 13, segments: 170 },
  { id: 'personal-to-region-report', slides: 3, groups: 7, segments: 52 }
];
const OPACITY_TOLERANCE = 0.002;

const groupsOf = (manifest) => manifest.slides.flatMap((slide) => slide.groups);
const countSegments = (manifest) => groupsOf(manifest).reduce((sum, group) => sum + group.segments.length, 0);
const deckBase = (deck) => deck.manifest.replace(/[^/]*$/, '');

function loadCourseware() {
  const window = { EFDesktop: {} };
  const context = vm.createContext({ window, EFDesktop: window.EFDesktop });
  const run = (file) => {
    const full = path.join(frontendDir, file);
    assert.ok(fs.existsSync(full), '缺少 build/frontend/' + file + '，请先运行 scripts/prepare_frontend.py');
    vm.runInContext(fs.readFileSync(full, 'utf8'), context, { filename: full });
  };
  run('desktop-version.js');
  run('courseware/catalog.js');
  window.EFDesktop.catalog.decks.forEach((deck) => run(deck.manifest));
  return JSON.parse(JSON.stringify(window.EFDesktop));
}

function checkFiles({ catalog, manifests }) {
  WEB_SOURCES.forEach((name) => assert.ok(
    fs.readFileSync(path.join(webDir, name)).equals(fs.readFileSync(path.join(frontendDir, name))),
    'build/frontend/' + name + ' 与 web/ 不一致，请重新运行 scripts/prepare_frontend.py'));
  assert.equal(catalog.schema, 1);
  assert.deepEqual(catalog.decks.map((deck) => deck.id), EXPECTED.map((deck) => deck.id));
  catalog.decks.forEach((deck, index) => {
    const manifest = manifests[deck.id];
    validateManifest(manifest);
    assert.deepEqual(
      { id: manifest.id, slides: manifest.slides.length, groups: groupsOf(manifest).length, segments: countSegments(manifest) },
      EXPECTED[index]);
    assert.deepEqual([deck.slideCount, deck.clickGroupCount], [EXPECTED[index].slides, EXPECTED[index].groups], '目录与清单的数量一致');
    const missing = [deck.thumbnail, ...listFrames(manifest).map((frame) => deckBase(deck) + frame)]
      .filter((file) => !fs.existsSync(path.join(frontendDir, file)) || fs.statSync(path.join(frontendDir, file)).size === 0);
    assert.deepEqual(missing, [], deck.id + ' 有缺失或空的资源');
  });
}

/** 在页面脚本之前注入：记录每次绘制的图层，并允许冻结放映所用的时钟。 */
function instrumentPage() {
  const realNow = performance.now.bind(performance);
  const prototype = CanvasRenderingContext2D.prototype;
  const { clearRect, drawImage } = prototype;
  const probe = window.__probe = {
    frozenAt: null,
    paints: [],
    freeze() { probe.frozenAt = realNow(); return probe.frozenAt; },
    nextFrames: () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  };
  performance.now = () => (probe.frozenAt === null ? realNow() : probe.frozenAt);
  prototype.clearRect = function (...args) { probe.paints.push([]); return clearRect.apply(this, args); };
  prototype.drawImage = function (image, ...args) {
    probe.paints[probe.paints.length - 1].push({ frame: image.src.replace(/^.*\/(?=frames\/)/, ''), opacity: this.globalAlpha });
    return drawImage.call(this, image, ...args);
  };
}

/** 按清单独立推算某一时刻应有的图层：同一画面只出现一次，完全不透明的画面盖住其下各层。 */
function expectedLayers(baseFrame, segments, elapsed) {
  const opacities = new Map();
  segments.forEach(({ frame, effect, delayMs, durationMs }) => {
    const progress = elapsed < delayMs ? 0 : effect === 'appear' || durationMs === 0 ? 1 : Math.min(1, (elapsed - delayMs) / durationMs);
    opacities.set(frame, Math.max(opacities.get(frame) || 0, progress));
  });
  const layers = [{ frame: baseFrame, opacity: 1 }, ...Array.from(opacities, ([frame, opacity]) => ({ frame, opacity }))].filter((layer) => layer.opacity > 0);
  return layers.slice(layers.map((layer) => layer.opacity).lastIndexOf(1));
}

function assertLayers(actual, expected, where) {
  assert.deepEqual(actual.map((layer) => layer.frame), expected.map((layer) => layer.frame), where + '：图层');
  actual.forEach((layer, index) => assert.ok(Math.abs(layer.opacity - expected[index].opacity) < OPACITY_TOLERANCE,
    where + '：' + layer.frame + ' 透明度 ' + layer.opacity + '，应为 ' + expected[index].opacity));
}

const midpoints = (segments) => Array.from(new Set(segments.map((segment) => segment.delayMs + segment.durationMs / 2))).sort((a, b) => a - b);
const finalFrame = (group) => group.segments.reduce((last, segment) => (segment.delayMs >= last.delayMs ? segment : last)).frame;

function positionText(manifest, slideIndex, completedGroups) {
  const total = manifest.slides[slideIndex].groups.length;
  return '第 ' + (slideIndex + 1) + ' 页，共 ' + manifest.slides.length + ' 页，' + (total ? '步骤 ' + completedGroups + ' / ' + total : '本页无动画');
}

function createDriver(tab) {
  const text = (selector) => tab.evaluate('document.querySelector(' + JSON.stringify(selector) + ').textContent');
  const lastPaint = () => tab.evaluate('__probe.paints[__probe.paints.length - 1]');
  const reach = (position, timeoutMs) => tab.waitFor('document.querySelector("#position").textContent === ' + JSON.stringify(position), timeoutMs);

  async function openHome(base) {
    await tab.goto('about:blank');
    await tab.goto(base + '/index.html');
    await tab.waitFor('document.querySelectorAll(".deck").length > 0 && [...document.images].every((image) => image.complete && image.naturalWidth)');
  }

  async function openDeck(index) {
    await tab.click('.deck:nth-child(' + (index + 1) + ') .deck-open');
    await tab.waitFor('!document.querySelector("#player").hidden && !document.querySelector("#player").classList.contains("is-loading")', 30000);
    assert.equal(await text('#notice'), '', '载入后没有缺图提示');
  }

  /** 页面内拿到的段数与每张画面的实际像素尺寸。 */
  async function checkLoadedDeck(deck, manifest, expected) {
    assert.equal(await tab.evaluate('EFDesktop.manifests[' + JSON.stringify(deck.id) + '].slides.flatMap((slide) => slide.groups).reduce((sum, group) => sum + group.segments.length, 0)'), expected.segments);
    const urls = listFrames(manifest).map((frame) => deckBase(deck) + frame);
    const wrongSize = await tab.evaluate('Promise.all(' + JSON.stringify(urls) + '.map((url) => new Promise((resolve) => { const image = new Image(); image.onload = image.onerror = () => resolve([url, image.naturalWidth, image.naturalHeight]); image.src = url; }))).then((sizes) => sizes.filter(([, width, height]) => width !== ' + manifest.width + ' || height !== ' + manifest.height + '))');
    assert.deepEqual(wrongSize, [], deck.id + ' 的画面尺寸与清单一致');
  }

  /** 按一次空格，在冻结的时钟上逐点核对图层，再放开时钟走到检查点。 */
  async function playSampled(baseFrame, segments, where, onSample) {
    const startedAt = await tab.evaluate('__probe.freeze()');
    await tab.press('Space');
    await tab.evaluate('__probe.nextFrames()');
    for (const elapsed of midpoints(segments)) {
      await tab.evaluate('__probe.frozenAt = ' + (startedAt + elapsed) + '; __probe.nextFrames()');
      assertLayers(await lastPaint(), expectedLayers(baseFrame, segments, elapsed), where + ' ' + elapsed + 'ms');
      if (onSample) await onSample(elapsed);
    }
    await tab.evaluate('__probe.frozenAt = null');
  }

  async function walkManually(manifest, onSample) {
    let frame = manifest.slides[0].initialFrame;
    let playedSegments = 0;
    for (const [slideIndex, slide] of manifest.slides.entries()) {
      const page = '第 ' + (slideIndex + 1) + ' 页';
      if (slideIndex > 0) {
        const { effect, durationMs } = slide.transition || {};
        if (effect === 'fade' && durationMs > 0) await playSampled(frame, [{ frame: slide.initialFrame, effect, delayMs: 0, durationMs }], page + '换页');
        else await tab.press('Space');
        frame = slide.initialFrame;
      }
      await reach(positionText(manifest, slideIndex, 0));
      assertLayers(await lastPaint(), [{ frame, opacity: 1 }], page + '初始画面');
      for (const [groupIndex, group] of slide.groups.entries()) {
        const where = page + '第 ' + (groupIndex + 1) + ' 步';
        await playSampled(frame, group.segments, where, onSample && ((elapsed) => onSample({ slideIndex, groupIndex, elapsed })));
        frame = finalFrame(group);
        await reach(positionText(manifest, slideIndex, groupIndex + 1));
        assertLayers(await lastPaint(), [{ frame, opacity: 1 }], where + '终点');
        playedSegments += group.segments.length;
      }
    }
    return playedSegments;
  }

  async function assertEnded(manifest) {
    const last = manifest.slides.length - 1;
    assert.equal(await text('#position'), positionText(manifest, last, manifest.slides[last].groups.length));
    assert.equal(await tab.evaluate('document.querySelector("#next").getAttribute("aria-disabled")'), 'true');
    assert.equal(await tab.evaluate('document.querySelector("#auto").getAttribute("aria-pressed")'), 'false');
    assert.equal(await tab.evaluate('document.querySelector("#stage-error").hidden'), true);
  }

  /** 整场放映的所有绘制：同一次绘制里没有重复画面，且清单中的每张画面都出现过。 */
  async function assertPaints(manifest) {
    const paints = await tab.evaluate('__probe.paints');
    const stacked = paints.filter((layers) => new Set(layers.map((layer) => layer.frame)).size !== layers.length);
    assert.equal(stacked.length, 0, '同一画面被叠画：' + JSON.stringify(stacked[0]));
    const painted = new Set(paints.flat().map((layer) => layer.frame));
    assert.deepEqual(listFrames(manifest).filter((frame) => !painted.has(frame)), [], '有画面从未放映');
    return paints;
  }

  return { text, openHome, openDeck, checkLoadedDeck, walkManually, assertEnded, assertPaints };
}

async function main() {
  const courseware = loadCourseware();
  checkFiles(courseware);
  console.log('✔ 真实目录、清单数量与资源完整');
  let passed = 1;
  const { catalog, manifests, build } = courseware;
  const browser = await launch();
  const notFound = [];
  const { server, origin } = await serve((pathname) => {
    const file = path.join(frontendDir, pathname);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return fs.readFileSync(file);
    // 站点图标由浏览器自行请求，页面没有引用
    if (pathname !== '/favicon.ico') notFound.push(pathname);
    return null;
  });
  try {
    const tab = await browser.openPage();
    await tab.call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + instrumentPage + ')()' });
    await tab.setMedia([{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await tab.setViewport(1366, 768);
    const driver = createDriver(tab);
    const shot = (name) => tab.screenshot(path.join(artifactsDir, name + '-1366x768.png'));
    const check = async (name, body) => { await body(); passed += 1; console.log('✔ ' + name); };

    await check('http:// 目录显示两套真实课件', async () => {
      await driver.openHome(origin);
      assert.equal(await tab.evaluate('document.querySelector("#deck-empty").hidden'), true);
      assert.deepEqual(await tab.evaluate('[...document.querySelectorAll(".deck-title")].map((node) => node.textContent)'), catalog.decks.map((deck) => deck.title));
      assert.deepEqual(await tab.evaluate('[...document.querySelectorAll(".deck-meta")].map((node) => node.textContent)'), EXPECTED.map((deck) => deck.slides + ' 页 · ' + deck.groups + ' 步动画'));
      assert.equal(await driver.text('#build-info'), '版本 ' + build.version);
      await shot('real-home');
    });

    for (const [index, deck] of catalog.decks.entries()) {
      const manifest = manifests[deck.id];
      const name = 'real-deck-' + (index + 1);
      await check('http:// 手动放映到末页：' + deck.title, async () => {
        await driver.openHome(origin);
        await driver.openDeck(index);
        await driver.checkLoadedDeck(deck, manifest, EXPECTED[index]);
        const samples = midpoints(manifest.slides[0].groups[0].segments);
        const played = await driver.walkManually(manifest, async ({ slideIndex, groupIndex, elapsed }) => {
          if (slideIndex === 0 && groupIndex === 0 && elapsed === samples[samples.length - 1]) await shot(name + '-animating');
        });
        assert.equal(played, EXPECTED[index].segments);
        await driver.assertEnded(manifest);
        await driver.assertPaints(manifest);
        await shot(name);
        await tab.press('Space');
        assert.equal(await driver.text('#notice'), '已经是最后一步');
      });
    }

    for (const [index, deck] of catalog.decks.entries()) {
      const manifest = manifests[deck.id];
      await check('file:// 自动放映到末页：' + deck.title, async () => {
        await driver.openHome(pathToFileURL(frontendDir).href);
        await driver.openDeck(index);
        await driver.checkLoadedDeck(deck, manifest, EXPECTED[index]);
        await tab.press('KeyA');
        await tab.waitFor('document.querySelector("#next").getAttribute("aria-disabled") === "true"', 120000);
        await driver.assertEnded(manifest);
        const paints = await driver.assertPaints(manifest);
        const fading = new Set(paints.flat().filter((layer) => layer.opacity < 1).map((layer) => layer.frame));
        assert.deepEqual(groupsOf(manifest).map(finalFrame).filter((frame) => !fading.has(frame)), [], '每一步都实际播放了淡入');
      });
    }

    await check('没有脚本异常、缺失文件或外部请求', async () => {
      assert.deepEqual(tab.problems, []);
      assert.deepEqual(notFound, []);
      const local = [origin + '/', pathToFileURL(frontendDir).href + '/', 'about:', 'data:', 'blob:'];
      assert.deepEqual(tab.requests.filter((url) => !local.some((prefix) => url.startsWith(prefix))), []);
    });
    console.log(passed + ' 项真实课件检查通过');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
