'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlayer, listFrames } = require('../courseware_player.js');

const segment = (frame, delayMs, durationMs, effect = 'fade') => ({ frame, effect, delayMs, durationMs });
const group = (...segments) => ({ id: segments[0].frame, trigger: 'click', segments });

function manifest() {
  return {
    schema: 1, id: 'deck', title: '测试课件', source: { name: 'deck.pptx', sha256: '0'.repeat(64) }, width: 1920, height: 1080,
    slides: [
      { id: 's1', number: 1, initialFrame: 's1', transition: { effect: 'fade', durationMs: 500 }, groups: [
        group(segment('s1a', 0, 400), segment('s1b', 600, 400)),
        group(segment('s1c', 0, 0, 'appear'))
      ] },
      { id: 's2', number: 2, initialFrame: 's2', transition: { effect: 'fade', durationMs: 500 }, groups: [] },
      { id: 's3', number: 3, initialFrame: 's3', transition: null, groups: [group(segment('s3a', 0, 200))] }
    ]
  };
}

function setup(hooks = {}, source = manifest()) {
  const changes = [], errors = [];
  const player = createPlayer(source, { groupDwellMs: 1000, slideDwellMs: 2000, ...hooks, onChange: (state) => changes.push(state), onError: (error) => errors.push(error) });
  return { player, changes, errors, state: () => player.getState() };
}

const at = (state) => [state.slideNumber, state.completedGroups, state.frame, state.phase];

/** 以 100ms 的帧间隔推进时间。 */
function runClock(player, fromMs, toMs) { for (let now = fromMs; now <= toMs; now += 100) player.tick(now); }

test('组内各段依次播放，全部结束后停下等待', () => {
  const { player, state } = setup();
  assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
  player.next();
  assert.equal(state().playing, true);
  player.tick(1000);
  player.tick(1200);
  assert.deepEqual(state().layers, [{ frame: 's1', opacity: 1 }, { frame: 's1a', opacity: 0.5 }]);
  assert.deepEqual(state().activeSegment, { index: 0, frame: 's1a', effect: 'fade' });
  player.tick(1500);
  assert.deepEqual(state().layers, [{ frame: 's1a', opacity: 1 }]);
  player.tick(1800);
  assert.equal(state().activeSegment.index, 1);
  player.tick(2000);
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
  runClock(player, 2100, 60000);
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
});

test('段按 delayMs 排序，时间重叠时逐层叠加', () => {
  const source = manifest();
  source.slides[0].groups[0].segments = [segment('late', 200, 400), segment('early', 0, 400)];
  const { player, state } = setup({}, source);
  player.next(); player.tick(0); player.tick(300);
  assert.deepEqual(state().layers, [{ frame: 's1', opacity: 1 }, { frame: 'early', opacity: 0.75 }, { frame: 'late', opacity: 0.25 }]);
  player.tick(600);
  assert.equal(state().frame, 'late');
});

test('同一画面的多个段只画一层，透明度不叠加', () => {
  const source = manifest();
  source.slides[0].groups[0].segments = [segment('s1a', 0, 400), segment('s1a', 0, 400), segment('s1a', 0, 800)];
  const { player, state } = setup({}, source);
  player.next(); player.tick(0); player.tick(200);
  assert.deepEqual(state().layers, [{ frame: 's1', opacity: 1 }, { frame: 's1a', opacity: 0.5 }]);
  player.tick(400);
  assert.equal(state().layers.at(-1).opacity, 1);
  assert.equal(state().phase, 'group');
  player.tick(800);
  assert.deepEqual(at(state()), [1, 1, 's1a', 'idle']);
});

test('动画进行中再按下一步，先收束到本组终点', () => {
  const { player, state } = setup();
  player.next(); player.tick(0); player.tick(100); player.next();
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
  player.next(); player.tick(200);
  assert.deepEqual(at(state()), [1, 2, 's1c', 'idle']);
});

test('无剩余组时切换到下一页，末页结束后保持不动', () => {
  const { player, state } = setup();
  player.goToSlide(2);
  player.next();
  assert.deepEqual(at(state()), [3, 0, 's3', 'idle']);
  player.next(); player.tick(0); player.tick(200);
  assert.deepEqual(at(state()), [3, 1, 's3a', 'ended']);
  assert.equal(state().ended, true);
  player.next();
  assert.deepEqual(at(state()), [3, 1, 's3a', 'ended']);
});

test('页面切换淡入，途中可收束或撤回', () => {
  const { player, state } = setup();
  const toTransition = () => { player.goToSlide(1); player.next(); player.next(); player.next(); player.next(); player.next(); };
  toTransition();
  assert.equal(state().phase, 'transition');
  player.tick(0); player.tick(250);
  assert.deepEqual(state().layers, [{ frame: 's1c', opacity: 1 }, { frame: 's2', opacity: 0.5 }]);
  player.next();
  assert.deepEqual(at(state()), [2, 0, 's2', 'idle']);
  toTransition();
  player.previous();
  assert.deepEqual(at(state()), [1, 2, 's1c', 'idle']);
});

test('回退：取消当前动画、逐组后退、退回上一页最后状态', () => {
  const { player, state } = setup();
  player.next(); player.next();
  player.next();
  player.previous();
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle'], '取消进行中的第 2 组');
  player.previous();
  assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
  player.previous();
  assert.deepEqual(at(state()), [1, 0, 's1', 'idle']);
  player.goToSlide(2); player.previous();
  assert.deepEqual(at(state()), [1, 2, 's1c', 'idle']);
});

test('跳页进入初始状态，越界页码被拒绝', () => {
  const { player, state } = setup();
  player.next();
  assert.equal(player.goToSlide(3), true);
  assert.deepEqual(at(state()), [3, 0, 's3', 'idle']);
  for (const bad of [0, 4, 1.5, NaN, '2']) assert.equal(player.goToSlide(bad), false);
  assert.equal(state().slideNumber, 3);
});

test('自动播放依次触发各组与各页，到末尾自动关闭', () => {
  const { player, state, changes } = setup();
  player.setAutoPlay(true);
  assert.equal(state().phase, 'group', '开启后立即触发第一组');
  runClock(player, 0, 20000);
  assert.deepEqual(at(state()), [3, 1, 's3a', 'ended']);
  assert.equal(state().auto, false);
  const rests = changes.filter((s) => s.phase === 'dwell' || s.phase === 'ended').map((s) => s.frame);
  assert.deepEqual(rests, ['s1b', 's1c', 's2', 's3', 's3a']);
});

test('自动播放在停留期间不受超长帧间隔影响而连跳', () => {
  const { player, state } = setup();
  player.setAutoPlay(true);
  player.tick(0); player.tick(60000);
  assert.deepEqual(at(state()), [1, 1, 's1b', 'dwell']);
  player.tick(120000);
  assert.equal(state().phase, 'dwell');
});

test('关闭自动播放后播完当前组再停下', () => {
  const { player, state } = setup();
  player.setAutoPlay(true);
  player.tick(0); player.tick(100);
  player.setAutoPlay(false);
  assert.equal(state().phase, 'group');
  runClock(player, 200, 20000);
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
});

test('失焦停止自动播放并停在检查点，恢复后时间不跳跃', () => {
  const { player, state } = setup();
  player.setAutoPlay(true);
  player.tick(0); player.tick(100);
  player.stop('blur');
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
  assert.equal(state().auto, false);
  assert.equal(state().stopReason, 'blur');
  runClock(player, 50000, 60000);
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
  player.next();
  assert.equal(state().stopReason, null);
});

test('静止时失焦不产生任何变化', () => {
  const { player, changes } = setup();
  player.stop('blur');
  assert.equal(changes.length, 0);
});

test('缺少组内画面：停止、报错且不能跳过，重新载入后继续', () => {
  const { player, state, errors } = setup();
  player.markFrameFailed('s1c');
  assert.equal(errors.length, 0);
  player.setAutoPlay(true);
  runClock(player, 0, 20000);
  assert.deepEqual(at(state()), [1, 1, 's1b', 'error']);
  assert.equal(state().auto, false);
  assert.equal(errors.length, 1);
  assert.deepEqual([errors[0].code, errors[0].frame, errors[0].slideNumber, errors[0].groupNumber], ['frame-missing', 's1c', 1, 2]);
  player.next();
  assert.deepEqual(at(state()), [1, 1, 's1b', 'error']);
  player.clearFrameFailure('s1c');
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
  player.next(); player.tick(0);
  assert.deepEqual(at(state()), [1, 2, 's1c', 'idle']);
});

test('缺少页面初始画面：不沿用上一页画面，可回退或跳页离开', () => {
  const { player, state } = setup();
  player.markFrameFailed('s2');
  player.goToSlide(2);
  assert.deepEqual(at(state()), [2, 0, null, 'error']);
  player.next();
  assert.equal(state().slideNumber, 2);
  player.previous();
  assert.deepEqual(at(state()), [1, 2, 's1c', 'idle']);
  player.next();
  assert.deepEqual(at(state()), [2, 0, null, 'error']);
  player.goToSlide(3);
  assert.deepEqual(at(state()), [3, 0, 's3', 'idle']);
});

test('播放中的画面失败时立即停止', () => {
  const { player, state, errors } = setup();
  player.next(); player.tick(0);
  player.markFrameFailed('s1b');
  assert.equal(state().phase, 'error');
  assert.equal(errors.length, 1);
});

test('减少动态效果：取消淡入，步骤与时间轴不变', () => {
  const { player, state } = setup({ reducedMotion: true });
  player.next(); player.tick(0); player.tick(100);
  assert.deepEqual(state().layers, [{ frame: 's1a', opacity: 1 }]);
  player.tick(1000);
  assert.deepEqual(at(state()), [1, 1, 's1b', 'idle']);
  player.next(); player.tick(1100); player.next();
  assert.deepEqual(at(state()), [2, 0, 's2', 'idle']);
});

test('dispose 后所有操作无效且不再回调', () => {
  const { player, state, changes, errors } = setup();
  player.setAutoPlay(true); player.tick(0);
  player.dispose();
  const count = changes.length;
  player.tick(5000); player.next(); player.previous(); player.setAutoPlay(true); player.stop('blur');
  player.markFrameFailed('s1'); player.clearFrameFailure('s1');
  assert.equal(player.goToSlide(2), false);
  assert.equal(state().phase, 'disposed');
  assert.equal(changes.length, count);
  assert.equal(errors.length, 0);
});

test('无效清单给出明确错误', () => {
  const broken = [
    [(m) => { m.schema = 2; }, /schema/],
    [(m) => { m.slides = []; }, /没有任何页面/],
    [(m) => { delete m.slides[1].initialFrame; }, /第 2 页缺少初始画面/],
    [(m) => { m.slides[0].groups[0].segments[0].effect = 'spin'; }, /效果不支持：spin/],
    [(m) => { m.slides[0].groups[1].segments = []; }, /第 2 步没有动画段/]
  ];
  broken.forEach(([change, expected]) => {
    const source = manifest();
    change(source);
    assert.throws(() => createPlayer(source, {}), expected);
  });
  assert.throws(() => createPlayer(null, {}), /内容为空/);
});

test('listFrames 去重并覆盖全部引用', () => {
  assert.deepEqual(listFrames(manifest()), ['s1', 's1a', 's1b', 's1c', 's2', 's3', 's3a']);
});
