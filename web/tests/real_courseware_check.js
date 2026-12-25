/* 真实课件验收：打开 build/frontend 的最终产物，用本机 Edge 实际播放两套课件每一步的正放与倒放视频并截图。
   先运行 scripts/prepare_frontend.py，再运行 node web/tests/real_courseware_check.js [前端目录]；任何一项失败都以非零码退出。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { listClips, validateManifest } = require('../courseware_player.js');
const { launch } = require('./support/edge.js');
const probe = require('./support/page_probe.js');
const { serve } = require('./support/static_server.js');

const webDir = path.join(__dirname, '..');
const frontendDir = path.resolve(process.argv[2] || path.join(webDir, '../build/frontend'));
const artifactsDir = path.join(__dirname, 'artifacts');
const WEB_SOURCES = ['index.html', 'app.css', 'app.js', 'courseware_player.js', 'clip_player.js', 'desktop-bridge.css', 'desktop-bridge.js'];
const EXPECTED = [
  { id: 'ecological-footprint-cases', slides: 4, groups: 13, segments: 170 },
  { id: 'personal-to-region-report', slides: 3, groups: 7, segments: 52 }
];
const EXPECTED_CLIPS = 20;
const EXPECTED_SEGMENTS = 222;
// 画面按约 60Hz 绘制，首末次绘制与视频端点、换向前后都可能相差几帧
const PAINT_TOLERANCE_MS = 100;
const DURATION_TOLERANCE_MS = 50;

const groupsOf = (manifest) => manifest.slides.flatMap((slide) => slide.groups);
const countSegments = (manifest) => groupsOf(manifest).reduce((sum, group) => sum + group.segments.length, 0);
const deckBase = (deck) => deck.manifest.replace(/[^/]*$/, '');
const finalFrame = (group) => group.segments.reduce((last, segment) => (segment.delayMs >= last.delayMs ? segment : last)).frame;
const allFrames = (manifest) => Array.from(new Set(manifest.slides.flatMap((slide) => [slide.initialFrame, ...slide.groups.flatMap((group) => group.segments.map((segment) => segment.frame))])));

function loadCourseware() {
  const window = { EFDesktop: {} };
  const context = vm.createContext({ window, EFDesktop: window.EFDesktop });
  const run = (file) => {
    const full = path.join(frontendDir, file);
    assert.ok(fs.existsSync(full), '缺少 ' + full + '，请先运行 scripts/prepare_frontend.py');
    vm.runInContext(fs.readFileSync(full, 'utf8'), context, { filename: full });
  };
  run('desktop-version.js');
  run('courseware/catalog.js');
  window.EFDesktop.catalog.decks.forEach((deck) => run(deck.manifest));
  return JSON.parse(JSON.stringify(window.EFDesktop));
}

function checkClipContract(manifest) {
  manifest.slides.forEach((slide) => {
    let checkpoint = slide.initialFrame;
    slide.groups.forEach(({ id, clip, segments }) => {
      assert.ok(clip, id + ' 缺少视频');
      assert.equal(clip.startFrame, checkpoint, id + ' 从上一检查点开始');
      assert.equal(clip.endFrame, finalFrame({ segments }), id + ' 停在全部效果完成后的画面');
      checkpoint = clip.endFrame;
    });
  });
}

function checkFiles({ catalog, manifests }) {
  WEB_SOURCES.forEach((name) => assert.ok(
    fs.readFileSync(path.join(webDir, name)).equals(fs.readFileSync(path.join(frontendDir, name))),
    name + ' 与 web/ 不一致，请重新运行 scripts/prepare_frontend.py'));
  assert.equal(catalog.schema, 1);
  assert.deepEqual(catalog.decks.map((deck) => deck.id), EXPECTED.map((deck) => deck.id));
  const clips = { forward: new Set(), reverse: new Set() };
  catalog.decks.forEach((deck, index) => {
    const manifest = manifests[deck.id];
    validateManifest(manifest);
    assert.deepEqual(
      { id: manifest.id, slides: manifest.slides.length, groups: groupsOf(manifest).length, segments: countSegments(manifest) },
      EXPECTED[index]);
    assert.deepEqual([deck.slideCount, deck.clickGroupCount], [EXPECTED[index].slides, EXPECTED[index].groups], '目录与清单的数量一致');
    checkClipContract(manifest);
    groupsOf(manifest).forEach(({ clip }) => ['forward', 'reverse'].forEach((direction) => clips[direction].add(deck.id + '/' + clip[direction])));
    const missing = [deck.thumbnail, ...[...allFrames(manifest), ...listClips(manifest)].map((file) => deckBase(deck) + file)]
      .filter((file) => !fs.existsSync(path.join(frontendDir, file)) || fs.statSync(path.join(frontendDir, file)).size === 0);
    assert.deepEqual(missing, [], deck.id + ' 有缺失或空的资源');
  });
  assert.deepEqual([clips.forward.size, clips.reverse.size], [EXPECTED_CLIPS, EXPECTED_CLIPS]);
  assert.equal(new Set([...clips.forward, ...clips.reverse]).size, EXPECTED_CLIPS * 2, '正放与倒放是不同的文件');
  assert.equal(catalog.decks.reduce((sum, deck) => sum + countSegments(manifests[deck.id]), 0), EXPECTED_SEGMENTS);
}

function positionText(manifest, slideIndex, completedGroups) {
  const total = manifest.slides[slideIndex].groups.length;
  return '第 ' + (slideIndex + 1) + ' 页，共 ' + manifest.slides.length + ' 页，' + (total ? '步骤 ' + completedGroups + ' / ' + total : '本页无动画');
}

/** 一次播放中画出的位置从头走到尾，且从不后退。 */
function assertPlayedThrough(times, durationMs, where) {
  assert.ok(times.length > 3, where + '：没有播放');
  assert.ok(times[0] <= PAINT_TOLERANCE_MS && times[times.length - 1] >= durationMs - PAINT_TOLERANCE_MS, where + '：只画出 ' + times[0] + '–' + times[times.length - 1] + 'ms，应为 0–' + durationMs + 'ms');
  assert.ok(times.every((time, index) => index === 0 || time >= times[index - 1]), where + '：位置后退');
}

function createDriver(tab) {
  const text = (selector) => tab.evaluate('document.querySelector(' + JSON.stringify(selector) + ').textContent');
  const call = (method, ...args) => tab.evaluate('__probe.' + method + '(' + args.map((arg) => JSON.stringify(arg)).join(', ') + ')');
  const READY = '!document.querySelector("#player").hidden && !document.querySelector("#player").classList.contains("is-loading")';

  async function openHome(base) {
    await tab.goto('about:blank');
    await tab.goto(base + '/index.html');
    await tab.waitFor('document.querySelectorAll(".deck").length > 0 && [...document.images].every((image) => image.complete && image.naturalWidth)');
  }

  async function waitUntilLoaded() {
    await tab.waitFor(READY, 60000);
    assert.equal(await text('#notice'), '', '载入后没有缺失提示');
  }

  async function openDeck(index) {
    await tab.click('.deck:nth-child(' + (index + 1) + ') .deck-open');
    await waitUntilLoaded();
  }

  /** 停在指定步骤：文字已更新，画布上是该检查点的静态画面。 */
  async function restAt(manifest, slideIndex, completedGroups, timeoutMs) {
    const { initialFrame, groups } = manifest.slides[slideIndex];
    const frame = completedGroups ? groups[completedGroups - 1].clip.endFrame : initialFrame;
    const position = positionText(manifest, slideIndex, completedGroups);
    await tab.waitFor('(() => { const layers = __probe.paints.at(-1).layers; return document.querySelector("#position").textContent === ' + JSON.stringify(position) +
      ' && layers.length === 1 && layers[0].kind === "frame" && layers[0].opacity === 1 && layers[0].file === ' + JSON.stringify(frame) + ' && layers[0].deck === ' + JSON.stringify(manifest.id) + '; })()', timeoutMs);
  }

  const resetPaints = () => tab.evaluate('__probe.startCapture()');
  const paints = () => tab.evaluate('__probe.paints.filter((paint) => !paint.loading).map((paint) => paint.layers)');
  const timesOf = (painted, file) => painted.flat().filter((layer) => layer.file === file).map((layer) => layer.timeMs);
  const assertNoBlank = (painted, where) => assert.ok(painted.every((layers) => layers.length > 0 && layers.every((layer) => layer.ready !== false)), where + '：有空白绘制');

  /** 页面内拿到的段数与每张画面的实际像素尺寸。 */
  async function checkLoadedDeck(deck, manifest, expected) {
    assert.equal(await tab.evaluate('EFDesktop.manifests[' + JSON.stringify(deck.id) + '].slides.flatMap((slide) => slide.groups).reduce((sum, group) => sum + group.segments.length, 0)'), expected.segments);
    const urls = allFrames(manifest).map((frame) => deckBase(deck) + frame);
    const wrongSize = await tab.evaluate('Promise.all(' + JSON.stringify(urls) + '.map((url) => new Promise((resolve) => { const image = new Image(); image.onload = image.onerror = () => resolve([url, image.naturalWidth, image.naturalHeight]); image.src = url; }))).then((sizes) => sizes.filter(([, width, height]) => width !== ' + manifest.width + ' || height !== ' + manifest.height + '))');
    assert.deepEqual(wrongSize, [], deck.id + ' 的画面尺寸与清单一致');
  }

  /** 逐帧核对文件内容：两端与静态画面吻合，倒放是正放的逐帧倒序。返回起止画面的色差。 */
  async function compareClip(deck, clip, where) {
    const url = (key) => deckBase(deck) + clip[key];
    const result = await call('compareClip', { forward: url('forward'), reverse: url('reverse'), startFrame: url('startFrame'), endFrame: url('endFrame') });
    const detail = where + '：' + JSON.stringify(result);
    result.durations.forEach((durationMs) => assert.ok(Math.abs(durationMs - clip.durationMs) <= DURATION_TOLERANCE_MS, '时长 ' + detail));
    assert.equal(result.reverseCount, result.count, '帧数 ' + detail);
    assert.ok(result.startGap < result.change / 2 && result.endGap < result.change / 2, '起止画面 ' + detail);
    assert.ok(result.mirrored < result.unmirrored / 2, '逐帧倒序 ' + detail);
    return result;
  }

  /** 在一步上依次验证：完整正放、完整倒放、正放中倒放、倒放中再前进；结束时停在该步完成后。 */
  async function exerciseGroup(manifest, slideIndex, groupIndex, change, where, onHold) {
    const { clip } = manifest.slides[slideIndex].groups[groupIndex];
    const atStart = () => restAt(manifest, slideIndex, groupIndex);
    const atEnd = () => restAt(manifest, slideIndex, groupIndex + 1);
    for (const [key, file, arrive] of [['Space', clip.forward, atEnd], ['ArrowLeft', clip.reverse, atStart]]) {
      await resetPaints();
      await tab.press(key);
      if (onHold) {
        await call('holdDuring', file, clip.durationMs * 0.4);
        await onHold(key === 'Space' ? 'animating' : 'reversing');
        await call('resume');
      }
      await arrive();
      const painted = await paints();
      assertPlayedThrough(timesOf(painted, file), clip.durationMs, where + (key === 'Space' ? '正放' : '倒放'));
      assertNoBlank(painted, where);
    }

    await resetPaints();
    await tab.press('Space');
    const pressed = await call('pressDuring', clip.forward, clip.durationMs * 0.5, 'ArrowLeft');
    await atStart();
    const painted = await paints();
    const firstReverse = painted.findIndex((layers) => layers[0].file === clip.reverse);
    assert.ok(firstReverse > 0, where + '：播放中回退没有倒放');
    const resumedMs = painted[firstReverse][0].timeMs;
    assert.ok(Math.abs(resumedMs - (clip.durationMs - pressed.timeMs)) <= PAINT_TOLERANCE_MS, where + '：正放到 ' + pressed.timeMs + 'ms 后从倒放 ' + resumedMs + 'ms 继续');
    assert.ok(painted.slice(pressed.paintIndex, firstReverse).every(([layer]) => layer.file === clip.forward), where + '：倒放首帧就绪前保持原画面');
    const jump = await call('paintDifference', firstReverse - 1, firstReverse);
    assert.ok(jump <= Math.max(1, change * 0.4), where + '：换向时画面跳变 ' + jump + '，起止相差 ' + change);
    assertNoBlank(painted, where);

    await tab.press('Space');
    await call('pressDuring', clip.forward, clip.durationMs * 0.3, 'ArrowLeft');
    await call('pressDuring', clip.reverse, 0, 'Space');
    await atEnd();
    await tab.evaluate('__probe.stopCapture()');
  }

  async function assertEnded(manifest) {
    const last = manifest.slides.length - 1;
    await restAt(manifest, last, manifest.slides[last].groups.length);
    assert.equal(await tab.evaluate('document.querySelector("#next").getAttribute("aria-disabled")'), 'true');
    assert.equal(await tab.evaluate('document.querySelector("#auto").getAttribute("aria-pressed")'), 'false');
    assert.equal(await tab.evaluate('document.querySelector("#stage-error").hidden'), true);
  }

  return { text, call, openHome, openDeck, waitUntilLoaded, restAt, paints, timesOf, assertNoBlank, checkLoadedDeck, compareClip, exerciseGroup, assertEnded };
}

async function main() {
  const courseware = loadCourseware();
  checkFiles(courseware);
  console.log('✔ 两套课件共 222 段效果、20 个正放与 20 个倒放视频，资源完整');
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
    await probe.install(tab);
    const setMotion = (value) => tab.setMedia([{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value }]);
    await setMotion('no-preference');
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
      const changes = new Map();
      await check('视频内容：倒放是正放的逐帧倒序，两端与静态画面吻合：' + deck.title, async () => {
        await driver.openHome(origin);
        for (const group of groupsOf(manifest)) changes.set(group, (await driver.compareClip(deck, group.clip, group.id)).change);
      });
      await check('http:// 每一步正放、倒放、播放中倒放与再前进，直到末页：' + deck.title, async () => {
        await driver.openHome(origin);
        await driver.openDeck(index);
        await driver.checkLoadedDeck(deck, manifest, EXPECTED[index]);
        for (const [slideIndex, slide] of manifest.slides.entries()) {
          if (slideIndex > 0) await tab.press('Space');
          await driver.restAt(manifest, slideIndex, 0);
          for (const [groupIndex, group] of slide.groups.entries()) {
            const onHold = slideIndex === 0 && groupIndex === 0 ? (stage) => shot(name + '-' + stage) : null;
            await driver.exerciseGroup(manifest, slideIndex, groupIndex, changes.get(group), '第 ' + (slideIndex + 1) + ' 页第 ' + (groupIndex + 1) + ' 步', onHold);
          }
        }
        await driver.assertEnded(manifest);
        await shot(name);
        await tab.press('Space');
        assert.equal(await driver.text('#notice'), '已经是最后一步');
      });
    }

    await check('播放中倒放、再前进、播放中切换课件，两套互不影响', async () => {
      const [first, second] = catalog.decks.map((deck) => manifests[deck.id]);
      const [firstClip, secondClip] = [first, second].map((manifest) => manifest.slides[0].groups[0].clip);
      const nextClip = first.slides[0].groups[1].clip;
      await driver.openHome(origin);
      await driver.openDeck(0);
      await tab.press('Space');
      await driver.call('pressDuring', firstClip.forward, firstClip.durationMs * 0.5, 'ArrowLeft');
      await driver.call('pressDuring', firstClip.reverse, 0, 'Space');
      await driver.restAt(first, 0, 1);
      await tab.press('Space');
      await driver.call('switchDeckDuring', nextClip.forward, nextClip.durationMs * 0.4, second.id);
      assert.deepEqual(await driver.call('activeVideos'), []);
      await tab.evaluate('__probe.paints.length = 0');
      await driver.waitUntilLoaded();
      await driver.restAt(second, 0, 0);
      await shot('real-switched-deck');
      await tab.press('Space');
      await driver.call('switchDeckDuring', secondClip.forward, secondClip.durationMs * 0.4, first.id);
      assert.ok((await driver.paints()).flat().every((layer) => layer.deck === second.id), '切换后没有画出上一套课件');
      await driver.waitUntilLoaded();
      await driver.restAt(first, 0, 0);
      await tab.evaluate('new Promise((resolve) => setTimeout(resolve, 1500))');
      await driver.restAt(first, 0, 0);
      assert.deepEqual(await driver.call('activeVideos'), []);
    });

    for (const [index, deck] of catalog.decks.entries()) {
      const manifest = manifests[deck.id];
      await check('file:// 自动正放到末页，再逐步倒放回首页：' + deck.title, async () => {
        await driver.openHome(pathToFileURL(frontendDir).href);
        await driver.openDeck(index);
        await driver.checkLoadedDeck(deck, manifest, EXPECTED[index]);
        await tab.press('KeyA');
        await tab.waitFor('document.querySelector("#next").getAttribute("aria-disabled") === "true"', 120000);
        await driver.assertEnded(manifest);
        for (let slideIndex = manifest.slides.length - 1; slideIndex >= 0; slideIndex -= 1) {
          for (let completed = manifest.slides[slideIndex].groups.length; completed >= 0; completed -= 1) {
            await driver.restAt(manifest, slideIndex, completed);
            if (slideIndex > 0 || completed > 0) await tab.press('ArrowLeft');
          }
        }
        const painted = await driver.paints();
        groupsOf(manifest).forEach(({ id, clip }) => ['forward', 'reverse'].forEach((direction) => assertPlayedThrough(driver.timesOf(painted, clip[direction]), clip.durationMs, id + ' ' + direction)));
        driver.assertNoBlank(painted, deck.id);
      });
    }

    await check('减少动态效果：两套课件都只切换静态画面', async () => {
      await setMotion('reduce');
      for (const [index, deck] of catalog.decks.entries()) {
        const manifest = manifests[deck.id];
        await driver.openHome(origin);
        await driver.openDeck(index);
        for (const [slideIndex, slide] of manifest.slides.entries()) {
          for (let completed = 0; completed <= slide.groups.length; completed += 1) {
            if (slideIndex > 0 || completed > 0) await tab.press('Space');
            await driver.restAt(manifest, slideIndex, completed);
          }
        }
        assert.ok((await driver.paints()).flat().every((layer) => layer.kind === 'frame' && layer.opacity === 1));
      }
      await setMotion('no-preference');
    });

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
