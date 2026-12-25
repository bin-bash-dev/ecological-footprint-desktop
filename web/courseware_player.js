/* 课件时间轴状态机：不接触 DOM 与计时器，时间只由 tick(now) 推入。 */
(function (factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') {
    window.EFDesktop = window.EFDesktop || {};
    window.EFDesktop.createPlayer = api.createPlayer;
    window.EFDesktop.listFrames = api.listFrames;
  }
}(function () {
  'use strict';

  const DEFAULT_GROUP_DWELL_MS = 1200;
  const DEFAULT_SLIDE_DWELL_MS = 3000;
  const SEGMENT_EFFECTS = ['fade', 'appear'];

  const isText = (value) => typeof value === 'string' && value.length > 0;
  const isDuration = (value) => Number.isFinite(value) && value >= 0;

  function requireValid(condition, message) {
    if (!condition) throw new Error('课件清单无效：' + message);
  }

  function validateManifest(manifest) {
    requireValid(manifest && typeof manifest === 'object', '内容为空');
    requireValid(manifest.schema === 1, '不支持的 schema ' + manifest.schema);
    requireValid(isText(manifest.id), '缺少 id');
    requireValid(manifest.width > 0 && manifest.height > 0, '缺少画面尺寸');
    requireValid(Array.isArray(manifest.slides) && manifest.slides.length > 0, '没有任何页面');
    manifest.slides.forEach((slide, slideIndex) => {
      const where = '第 ' + (slideIndex + 1) + ' 页';
      requireValid(slide && isText(slide.initialFrame), where + '缺少初始画面');
      requireValid(Array.isArray(slide.groups), where + '缺少 groups');
      requireValid(!slide.transition || isDuration(slide.transition.durationMs || 0), where + '切换时长无效');
      slide.groups.forEach((group, groupIndex) => {
        const step = where + '第 ' + (groupIndex + 1) + ' 步';
        requireValid(group && Array.isArray(group.segments) && group.segments.length > 0, step + '没有动画段');
        group.segments.forEach((segment) => {
          requireValid(segment && isText(segment.frame), step + '缺少画面');
          requireValid(SEGMENT_EFFECTS.includes(segment.effect), step + '效果不支持：' + segment.effect);
          requireValid(isDuration(segment.delayMs) && isDuration(segment.durationMs), step + '时间无效');
        });
      });
    });
  }

  /** 列出一套课件引用的全部画面，按首次出现的顺序去重。 */
  function listFrames(manifest) {
    const frames = new Set();
    manifest.slides.forEach((slide) => {
      frames.add(slide.initialFrame);
      slide.groups.forEach((group) => group.segments.forEach((segment) => frames.add(segment.frame)));
    });
    return Array.from(frames);
  }

  function planGroup(group) {
    const segments = group.segments
      .map((segment, order) => ({ segment, order }))
      .sort((a, b) => a.segment.delayMs - b.segment.delayMs || a.order - b.order)
      .map((entry) => entry.segment);
    return {
      segments,
      totalMs: Math.max(...segments.map((segment) => segment.delayMs + segment.durationMs)),
      finalFrame: segments[segments.length - 1].frame
    };
  }

  /**
   * hooks.onChange(state)、hooks.onError(error) 为合同回调；
   * hooks.groupDwellMs / slideDwellMs 是自动播放在组间与换页前的停留时间；
   * hooks.reducedMotion 为真时淡入改为直接出现，时间轴与检查点不变。
   */
  function createPlayer(manifest, hooks) {
    validateManifest(manifest);
    const options = hooks || {};
    const onChange = options.onChange || function () {};
    const onError = options.onError || function () {};
    const groupDwellMs = isDuration(options.groupDwellMs) ? options.groupDwellMs : DEFAULT_GROUP_DWELL_MS;
    const slideDwellMs = isDuration(options.slideDwellMs) ? options.slideDwellMs : DEFAULT_SLIDE_DWELL_MS;
    const slides = manifest.slides.map((slide) => ({
      initialFrame: slide.initialFrame,
      transition: slide.transition || null,
      groups: slide.groups.map(planGroup)
    }));
    const lastSlideIndex = slides.length - 1;
    const failedFrames = new Set();

    // phase: idle | group | transition | dwell | ended | error | disposed
    let phase = 'idle';
    let slideIndex = 0;
    let completedGroups = 0;
    let auto = false;
    let reducedMotion = Boolean(options.reducedMotion);
    let phaseStartedAt = null;
    let transitionFrom = null;
    let layers = [];
    let activeSegment = null;
    let error = null;
    let stopReason = null;

    const currentSlide = () => slides[slideIndex];
    const hasMoreGroups = () => completedGroups < currentSlide().groups.length;
    const isAtEnd = () => slideIndex === lastSlideIndex && !hasMoreGroups();
    const checkpointFrame = () => (completedGroups === 0
      ? currentSlide().initialFrame
      : currentSlide().groups[completedGroups - 1].finalFrame);
    const solid = (frame) => [{ frame, opacity: 1 }];

    function getState() {
      const visible = layers.filter((layer) => layer.opacity > 0);
      return {
        phase,
        slideIndex,
        slideNumber: slideIndex + 1,
        slideCount: slides.length,
        completedGroups,
        groupCount: currentSlide().groups.length,
        activeGroupIndex: phase === 'group' ? completedGroups : null,
        activeSegment,
        frame: visible.length ? visible[visible.length - 1].frame : null,
        layers: layers.map((layer) => ({ frame: layer.frame, opacity: layer.opacity })),
        playing: phase === 'group' || phase === 'transition',
        auto,
        ended: phase === 'ended',
        stopReason,
        error
      };
    }

    const emit = () => onChange(getState());

    function enterPhase(nextPhase) {
      phase = nextPhase;
      phaseStartedAt = null;
      activeSegment = null;
      if (nextPhase !== 'error') error = null;
    }

    function fail(frame, groupNumber) {
      auto = false;
      const checkpoint = checkpointFrame();
      layers = failedFrames.has(checkpoint) ? [] : solid(checkpoint);
      enterPhase('error');
      error = {
        code: 'frame-missing',
        frame,
        slideNumber: slideIndex + 1,
        groupNumber,
        message: '第 ' + (slideIndex + 1) + ' 页' + (groupNumber ? '第 ' + groupNumber + ' 步' : '') + '的画面无法载入'
      };
      emit();
      onError(error);
    }

    /** 停在当前检查点；自动播放时进入停留阶段。 */
    function rest() {
      const frame = checkpointFrame();
      if (failedFrames.has(frame)) { fail(frame, completedGroups || null); return; }
      layers = solid(frame);
      if (isAtEnd()) { auto = false; enterPhase('ended'); } else enterPhase(auto ? 'dwell' : 'idle');
      emit();
    }

    function startGroup() {
      const missing = currentSlide().groups[completedGroups].segments.find((segment) => failedFrames.has(segment.frame));
      if (missing) { fail(missing.frame, completedGroups + 1); return; }
      layers = solid(checkpointFrame());
      enterPhase('group');
      emit();
    }

    function startNextSlide() {
      const previousFrame = checkpointFrame();
      slideIndex += 1;
      completedGroups = 0;
      const transition = currentSlide().transition;
      const fades = transition && transition.effect === 'fade' && transition.durationMs > 0 && !reducedMotion;
      if (!fades || failedFrames.has(currentSlide().initialFrame)) { rest(); return; }
      transitionFrom = previousFrame;
      layers = solid(previousFrame);
      enterPhase('transition');
      emit();
    }

    function advance() {
      if (hasMoreGroups()) startGroup();
      else if (slideIndex < lastSlideIndex) startNextSlide();
      else rest();
    }

    /** 让进行中的动画立即到达终点检查点。 */
    function settle() {
      if (phase === 'group') completedGroups += 1;
      rest();
    }

    function segmentOpacity(segment, elapsed) {
      if (elapsed < segment.delayMs) return 0;
      if (segment.effect === 'appear' || reducedMotion || segment.durationMs === 0) return 1;
      return Math.min(1, (elapsed - segment.delayMs) / segment.durationMs);
    }

    /**
     * 每个画面都是完整状态，因此最后一个不透明画面以下的层可以丢弃；
     * 多个形状同时出现时各段共用一个画面，只能画一层，否则透明度会叠加、淡入变快。
     */
    function groupLayers(group, elapsed) {
      let stack = solid(checkpointFrame());
      group.segments.forEach((segment) => {
        const opacity = segmentOpacity(segment, elapsed);
        const top = stack[stack.length - 1];
        if (top.frame === segment.frame) top.opacity = Math.max(top.opacity, opacity);
        else if (opacity === 1) stack = solid(segment.frame);
        else if (opacity > 0) stack.push({ frame: segment.frame, opacity });
      });
      return stack;
    }

    function latestStartedSegment(group, elapsed) {
      let found = null;
      group.segments.forEach((segment, index) => {
        if (elapsed >= segment.delayMs) found = { index, frame: segment.frame, effect: segment.effect };
      });
      return found;
    }

    const visualKey = () => JSON.stringify([layers, activeSegment]);

    function tick(now) {
      if (phase !== 'group' && phase !== 'transition' && phase !== 'dwell') return;
      if (phaseStartedAt === null) phaseStartedAt = now;
      const elapsed = Math.max(0, now - phaseStartedAt);
      if (phase === 'dwell') {
        if (elapsed >= (hasMoreGroups() ? groupDwellMs : slideDwellMs)) advance();
        return;
      }
      const before = visualKey();
      if (phase === 'group') {
        const group = currentSlide().groups[completedGroups];
        if (elapsed >= group.totalMs) { settle(); return; }
        layers = groupLayers(group, elapsed);
        activeSegment = latestStartedSegment(group, elapsed);
      } else {
        const durationMs = currentSlide().transition.durationMs;
        if (elapsed >= durationMs) { settle(); return; }
        layers = solid(transitionFrom);
        if (elapsed > 0) layers.push({ frame: currentSlide().initialFrame, opacity: elapsed / durationMs });
      }
      if (visualKey() !== before) emit();
    }

    function next() {
      if (phase === 'disposed') return;
      stopReason = null;
      if (phase === 'group' || phase === 'transition') { settle(); return; }
      if (phase === 'error') { rest(); if (phase === 'error') return; }
      advance();
    }

    function previous() {
      if (phase === 'disposed') return;
      stopReason = null;
      if (phase !== 'group') {
        if (completedGroups > 0) completedGroups -= 1;
        else if (slideIndex > 0) {
          slideIndex -= 1;
          completedGroups = currentSlide().groups.length;
        }
      }
      rest();
    }

    function goToSlide(number) {
      if (phase === 'disposed' || !Number.isInteger(number) || number < 1 || number > slides.length) return false;
      stopReason = null;
      slideIndex = number - 1;
      completedGroups = 0;
      rest();
      return true;
    }

    function setAutoPlay(enabled) {
      if (phase === 'disposed') return;
      const wanted = Boolean(enabled);
      if (wanted === auto) return;
      stopReason = null;
      if (!wanted) {
        auto = false;
        if (phase === 'dwell') rest(); else emit();
        return;
      }
      if (phase === 'ended') return;
      if (phase === 'error') { rest(); if (phase === 'error') return; }
      auto = true;
      if (phase === 'idle') advance(); else emit();
    }

    /** 失焦等外部原因：关闭自动播放，并把进行中的动画收束到检查点。 */
    function stop(reason) {
      const isMoving = phase === 'group' || phase === 'transition';
      if (phase === 'disposed' || (!isMoving && !auto)) return;
      auto = false;
      stopReason = reason || 'stopped';
      settle();
    }

    function markFrameFailed(frame) {
      if (phase === 'disposed' || failedFrames.has(frame)) return;
      failedFrames.add(frame);
      if (phase === 'error') return;
      const activeGroup = phase === 'group' ? currentSlide().groups[completedGroups] : null;
      if (activeGroup && activeGroup.segments.some((segment) => segment.frame === frame)) fail(frame, completedGroups + 1);
      else if (checkpointFrame() === frame) fail(frame, completedGroups || null);
    }

    /** 画面重新载入成功后调用；若正停在该画面的错误上则恢复到检查点。 */
    function clearFrameFailure(frame) {
      if (phase === 'disposed' || !failedFrames.delete(frame)) return;
      if (phase === 'error' && error.frame === frame) rest();
    }

    function setReducedMotion(enabled) { reducedMotion = Boolean(enabled); }

    function dispose() {
      auto = false;
      enterPhase('disposed');
      layers = [];
      failedFrames.clear();
    }

    layers = solid(checkpointFrame());
    if (isAtEnd()) phase = 'ended';

    return {
      next, previous, goToSlide, setAutoPlay, tick, stop, dispose, getState,
      markFrameFailed, clearFrameFailure, setReducedMotion
    };
  }

  return { createPlayer, listFrames, validateManifest };
}));
