'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createPlayer, listClips, listFrames } = require('../courseware_player.js');

const webDir = path.join(__dirname, '..');
const fixtureDir = path.join(__dirname, 'fixture');
const read = (name) => fs.readFileSync(path.join(webDir, name), 'utf8');

test('根页面按合同顺序载入版本、目录、状态机与界面脚本', () => {
  const scripts = Array.from(read('index.html').matchAll(/<script src="([^"]+)">/g), (match) => match[1]);
  assert.deepEqual(scripts, ['desktop-version.js', 'courseware/catalog.js', 'courseware_player.js', 'clip_player.js', 'app.js']);
  assert.match(read('index.html'), /href="calculator\/index\.html"/);
});

test('运行时文件不发起网络请求', () => {
  for (const name of ['index.html', 'app.js', 'app.css', 'courseware_player.js', 'clip_player.js', 'desktop-bridge.js', 'desktop-bridge.css']) {
    assert.doesNotMatch(read(name), /https?:\/\/|\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|@import/, name);
  }
});

test('返回入口指向课件目录并在打印时隐藏', () => {
  assert.match(read('desktop-bridge.js'), /'\.\.\/index\.html'/);
  assert.match(read('desktop-bridge.css'), /@media print \{ \.ef-desktop-return \{ display: none !important; \} \}/);
});

test('fixture 符合目录与清单合同，引用的画面与视频全部存在，且两种放映模式各有一套', () => {
  const window = {};
  const load = (name) => vm.runInNewContext(fs.readFileSync(path.join(fixtureDir, name), 'utf8'), { window });
  load('desktop-version.js');
  load('courseware/catalog.js');
  const { build, catalog } = window.EFDesktop;
  assert.match(build.version, /-r\d+$/);
  assert.equal(catalog.decks.length, 2);
  const clipCounts = [];
  for (const deck of catalog.decks) {
    load(deck.manifest);
    const manifest = window.EFDesktop.manifests[deck.id];
    assert.equal(manifest.slides.length, deck.slideCount);
    assert.equal(manifest.slides.reduce((sum, slide) => sum + slide.groups.length, 0), deck.clickGroupCount);
    assert.doesNotThrow(() => createPlayer(manifest, {}));
    const deckDir = path.dirname(deck.manifest);
    const files = [deck.thumbnail, ...[...listFrames(manifest), ...listClips(manifest)].map((frame) => deckDir + '/' + frame)];
    files.forEach((file) => assert.ok(fs.existsSync(path.join(fixtureDir, file)), file));
    clipCounts.push(listClips(manifest).length);
  }
  assert.deepEqual(clipCounts, [catalog.decks[0].clickGroupCount * 2, 0]);
});
