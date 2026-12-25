'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlayer, listClips, listFrames } = require('../courseware_player.js');

function group(name, startFrame, endFrame, durationMs) {
  return {
    id: name, trigger: 'click',
    segments: [{ frame: name + '-mid', effect: 'fade', delayMs: 0, durationMs: durationMs / 2 }, { frame: endFrame, effect: 'fade', delayMs: durationMs / 2, durationMs: durationMs / 2 }],
    clip: { forward: name + '-f', reverse: name + '-r', durationMs, startFrame, endFrame }
  };
}

function manifest() {
  return {
    schema: 1, id: 'deck', title: '视频课件', source: { name: 'deck.pptx', sha256: '0'.repeat(64) }, width: 1920, height: 1080,
    slides: [
      { id: 's1', number: 1, initialFrame: 's1', transition: { effect: 'fade', durationMs: 500 }, groups: [group('g1', 's1', 's1a', 1000), group('g2', 's1a', 's1b', 400)] },
      { id: 's2', number: 2, initialFrame: 's2', transition: { effect: 'fade', durationMs: 500 }, groups: [group('g3', 's2', 's2a', 600)] }
    ]
  };
}

const infoFor = (durationMs) => ({ durationMs, width: 1920, height: 1080, seekable: true });

function setup(hooks = {}, durations = {}) {
  const source = manifest();
  const video = { timeMs: null };
  const changes = [], errors = [];
  const player = createPlayer(source, { groupDwellMs: 1000, slideDwellMs: 2000, readClipTime: () => video.timeMs, ...hooks, onChange: (state) => changes.push(state), onError: (error) => errors.push(error) });
  source.slides.flatMap((slide) => slide.groups).forEach(({ clip }) => ['forward', 'reverse'].forEach((direction) => {
    player.setClipInfo(clip[direction], infoFor(durations[clip[direction]] || clip.durationMs));
  }));
  const state = () => player.getState();
  const playing = () => { const { clip } = state(); return clip && [clip.file, clip.fromMs]; };
  /** 让当前视频播完，位置停在它的末尾。 */
  const finish = () => { const { id, file } = state().clip; const clip = source.slides.flatMap((slide) => slide.groups).map((item) => item.clip).find((item) => [item.forward, item.reverse].includes(file)); player.clipEnded(id, durations[file] || clip.durationMs); };
  return { player, video, changes, errors, state, playing, finish };
}

const at = (state) => [state.slideNumber, state.completedGroups, state.frame, state.phase];

test('下一步从 0 播放正放视频，时间流逝不推进步骤，播完才停在终点画面', () => {
  const { player, video, state, playing, finish } = setup();
  player.next();
  assert.deepEqual(playing(), ['g1-f', 0]);
  assert.equal(state().clip.direction, 'forward');
  assert.equal(state().frame, 's1', '首帧就绪前由起始画面垫底');
  for (let now = 0; now <= 3000; now += 100) { video.timeMs = now / 10; player.tick(now); }
  assert.equal(state().phase, 'group');
  finish();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
  assert.equal(state().clip, null);
});

test('正放中下一步收束到本组终点，再按才播放下一组', () => {
  const { player, video, state, playing } = setup();
  player.next(); video.timeMs = 300; player.next();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
  player.next();
  assert.deepEqual(playing(), ['g2-f', 0]);
});

test('正放中回退：按倒放视频的实测时长从对应位置接着倒放，播完停在起始画面', () => {
  const { player, video, state, playing, finish } = setup({}, { 'g1-f': 967, 'g1-r': 1033 });
  player.next(); video.timeMs = 300; player.previous();
  assert.deepEqual(playing(), ['g1-r', 733]);
  assert.equal(state().clip.direction, 'reverse');
  assert.equal(state().playing, true);
  finish();
  assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
});

test('正放尚未出画或刚开始就回退，直接回到起始画面', () => {
  for (const timeMs of [null, 0, 20]) {
    const { player, video, state } = setup();
    player.next(); video.timeMs = timeMs; player.previous();
    assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
  }
});

test('正放位置超过倒放视频长度时，从 0 开始倒放', () => {
  const { player, video, playing } = setup({}, { 'g1-f': 1040, 'g1-r': 960 });
  player.next(); video.timeMs = 1000; player.previous();
  assert.deepEqual(playing(), ['g1-r', 0]);
});

test('组完成后回退：从头倒放上一组，逐组回到页首', () => {
  const { player, state, playing, finish } = setup();
  player.next(); player.next(); player.next(); player.next();
  assert.deepEqual(at(state()), [1, 2, 's1b', 'idle']);
  player.previous();
  assert.deepEqual(playing(), ['g2-r', 0]);
  assert.equal(state().frame, 's1b', '首帧就绪前由终点画面垫底');
  finish();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
  player.previous();
  assert.deepEqual(playing(), ['g1-r', 0]);
  finish();
  player.previous();
  assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
});

test('倒放中：再回退收束到起始画面，下一步收束到终点画面', () => {
  const { player, state, playing } = setup();
  player.next(); player.next();
  player.previous(); player.previous();
  assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
  player.next(); player.next(); player.previous(); player.next();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
  player.next();
  assert.deepEqual(playing(), ['g2-f', 0]);
});

test('页首回退到上一页最后状态，再回退才倒放；放映结束后也能倒放', () => {
  const { player, state, playing } = setup();
  player.goToSlide(2); player.previous();
  assert.deepEqual(at(state()), [1, 2, 's1b', 'idle']);
  player.previous();
  assert.deepEqual(playing(), ['g2-r', 0]);
  player.goToSlide(2); player.next(); player.next();
  assert.equal(state().ended, true);
  player.previous();
  assert.deepEqual(playing(), ['g3-r', 0]);
  assert.equal(state().ended, false);
});

test('被取消的视频迟到的结束通知不影响当前视频', () => {
  const { player, video, state, playing } = setup();
  player.next();
  const staleId = state().clip.id;
  video.timeMs = 500; player.previous();
  player.clipEnded(staleId, 1000);
  assert.deepEqual(playing(), ['g1-r', 500]);
  player.goToSlide(2);
  player.clipEnded(staleId + 1, 1000);
  assert.deepEqual(at(state()), [2, 0, 's2', 'idle']);
});

test('跳页取消视频并进入目标页初始状态', () => {
  const { player, state } = setup();
  player.next(); player.goToSlide(2);
  assert.deepEqual(at(state()), [2, 0, 's2', 'idle']);
  assert.equal(state().clip, null);
});

test('自动播放：停留时间从视频播完算起，换页前停留更久', () => {
  const { player, state, playing, finish } = setup();
  player.setAutoPlay(true);
  assert.deepEqual(playing(), ['g1-f', 0]);
  finish(); player.tick(5000); player.tick(5900);
  assert.equal(state().phase, 'dwell');
  player.tick(6000);
  assert.deepEqual(playing(), ['g2-f', 0]);
  finish(); player.tick(7000); player.tick(8900);
  assert.deepEqual(at(state()), [1, 2, 's1b', 'dwell']);
  player.tick(9000);
  assert.equal(state().phase, 'transition');
  player.tick(9100); player.tick(9600);
  assert.deepEqual(at(state()), [2, 0, 's2', 'dwell']);
  player.tick(10000); player.tick(11000); finish();
  assert.deepEqual([state().ended, state().auto], [true, false]);
});

test('失焦：正放停在终点画面，倒放停在起始画面，并关闭自动播放', () => {
  const { player, state } = setup();
  player.setAutoPlay(true); player.stop('blur');
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
  assert.deepEqual([state().auto, state().stopReason], [false, 'blur']);
  player.previous(); player.stop('blur');
  assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
});

test('减少动态效果：前进与回退只切换静态画面，播放途中开启则立即收束', () => {
  const { player, state, changes } = setup({ reducedMotion: true });
  player.next(); player.next();
  assert.deepEqual(at(state()), [1, 2, 's1b', 'idle']);
  player.previous();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
  assert.ok(changes.every((change) => change.clip === null));
  player.setReducedMotion(false); player.next();
  assert.ok(state().clip);
  player.setReducedMotion(true);
  assert.deepEqual(at(state()), [1, 2, 's1b', 'idle']);
});

test('视频不能使用时停在原处报错，不退回静态放映，修复后继续', () => {
  const { player, state, errors, playing } = setup();
  player.markClipFailed('g2-f', 'load');
  assert.equal(errors.length, 0, '到达之前不打断放映');
  player.setAutoPlay(true); player.clipEnded(state().clip.id, 1000);
  player.tick(0); player.tick(1000);
  assert.deepEqual(at(state()), [1, 1, 's1a', 'error']);
  assert.equal(state().auto, false);
  assert.deepEqual(errors.map((error) => [error.code, error.file, error.message]), [['clip-load', 'g2-f', '第 1 页第 2 步的视频无法载入']]);
  player.next();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'error'], '不能跳过');
  assert.deepEqual(player.getFailedClips(), ['g2-f']);
  assert.equal(player.setClipInfo('g2-f', infoFor(400)), null);
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
  player.next();
  assert.deepEqual(playing(), ['g2-f', 0]);
});

test('倒放视频不能使用时停在组完成后的画面并报错', () => {
  const { player, video, state, errors } = setup();
  player.markClipFailed('g1-r', 'load');
  player.next(); player.next(); player.previous();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'error']);
  assert.equal(errors[0].message, '第 1 页第 1 步的倒放视频无法载入');
  player.goToSlide(1); player.next(); video.timeMs = 500; player.previous();
  assert.deepEqual(at(state()), [1, 1, 's1a', 'error']);
});

test('播放途中解码失败立即停止', () => {
  const { player, state, errors } = setup();
  player.next(); player.markClipFailed('g1-f', 'decode');
  assert.deepEqual(at(state()), [1, 0, 's1', 'error']);
  assert.equal(errors[0].message, '第 1 页第 1 步的视频无法解码');
});

test('实测时长、尺寸或定位能力不符合清单时拒绝播放', () => {
  const cases = [[{ durationMs: 1051 }, 'duration'], [{ durationMs: 949 }, 'duration'], [{ durationMs: Infinity }, 'duration'], [{ durationMs: NaN }, 'duration'], [{ width: 1280 }, 'size'], [{ seekable: false }, 'seek'], [{ durationMs: 1033 }, null]];
  cases.forEach(([change, reason]) => {
    const { player, state } = setup();
    assert.equal(player.setClipInfo('g1-f', { ...infoFor(1000), ...change }), reason);
    player.next();
    assert.equal(state().error && state().error.code, reason && 'clip-' + reason);
  });
});

test('没有登记实测信息的视频不播放', () => {
  const player = createPlayer(manifest(), {});
  player.next();
  assert.equal(player.getState().error.code, 'clip-load');
});

test('视频提前结束按时长不符报错', () => {
  const { player, state } = setup();
  player.next(); player.clipEnded(state().clip.id, 600);
  assert.equal(state().error.code, 'clip-duration');
  assert.equal(state().completedGroups, 0);
});

test('视频持续没有进展时报错，一次超长停顿不算', () => {
  const { player, video, state } = setup();
  player.next(); video.timeMs = 100;
  player.tick(0); player.tick(60000);
  assert.equal(state().phase, 'group');
  for (let now = 60100; now <= 64000; now += 100) player.tick(now);
  assert.equal(state().phase, 'group');
  for (let now = 64100; now <= 66000; now += 100) player.tick(now);
  assert.equal(state().error.code, 'clip-stalled');
});

test('dispose 后视频通知无效', () => {
  const { player, state, changes } = setup();
  player.next();
  const { id } = state().clip, count = changes.length;
  player.dispose();
  player.clipEnded(id, 1000); player.markClipFailed('g1-f', 'load'); player.setClipInfo('g1-f', infoFor(1000));
  assert.deepEqual([state().phase, state().clip, changes.length], ['disposed', null, count]);
});

test('清单中视频信息不完整或只有部分组带视频时拒绝', () => {
  const broken = [
    [(m) => { delete m.slides[0].groups[0].clip.reverse; }, /第 1 页第 1 步视频缺少 reverse/],
    [(m) => { m.slides[0].groups[1].clip.durationMs = 900; }, /第 2 步视频时长与动画段不一致/],
    [(m) => { delete m.slides[1].groups[0].clip; }, /有 1 步缺少视频/]
  ];
  broken.forEach(([change, expected]) => {
    const source = manifest();
    change(source);
    assert.throws(() => createPlayer(source, {}), expected);
  });
});

test('有视频的课件只载入起止画面与正反向视频', () => {
  assert.deepEqual(listFrames(manifest()), ['s1', 's1a', 's1b', 's2', 's2a']);
  assert.deepEqual(listClips(manifest()), ['g1-f', 'g1-r', 'g2-f', 'g2-r', 'g3-f', 'g3-r']);
});
