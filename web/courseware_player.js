/* 课件时间轴状态机：不接触 DOM 与计时器，时间只由 tick(now) 推入。 */
(function (factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') {
    window.EFDesktop = window.EFDesktop || {};
    window.EFDesktop.createPlayer = api.createPlayer;
    window.EFDesktop.listFrames = api.listFrames;
    window.EFDesktop.listClips = api.listClips;
  }
}(function () {
  'use strict';

  const DEFAULT_GROUP_DWELL_MS = 1200;
  const DEFAULT_SLIDE_DWELL_MS = 3000;
  const SEGMENT_EFFECTS = ['fade', 'appear'];
  const CLIP_FRAME_MS = 1000 / 30;
  // 视频只能是整帧长度，与清单时长最多相差一帧，另留容器时间戳的舍入余量
  const CLIP_DURATION_TOLERANCE_MS = 50;
  const CLIP_STALL_MS = 5000;
  // 单次计时间隔的上限：系统休眠或切换窗口造成的停顿不算视频卡住
  const CLIP_STALL_STEP_MS = 250;
  const CLIP_PROBLEMS = {
    load: '无法载入', decode: '无法解码', duration: '时长不符', size: '尺寸不符', seek: '无法定位', stalled: '播放中断'
  };

  const isText = (value) => typeof value === 'string' && value.length > 0;
  const isDuration = (value) => Number.isFinite(value) && value >= 0;

  function requireValid(condition, message) {
    if (!condition) throw new Error('课件清单无效：' + message);
  }

  function validateClip(clip, group, step) {
    ['forward', 'reverse', 'startFrame', 'endFrame'].forEach((key) => requireValid(isText(clip[key]), step + '视频缺少 ' + key));
    const expectedMs = Math.max(...group.segments.map((segment) => segment.delayMs + segment.durationMs));
    requireValid(isDuration(clip.durationMs) && Math.abs(clip.durationMs - expectedMs) <= 1, step + '视频时长与动画段不一致');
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
        if (group.clip) validateClip(group.clip, group, step);
      });
    });
    const groups = manifest.slides.flatMap((slide) => slide.groups);
    const withoutClip = groups.filter((group) => !group.clip).length;
    requireValid(withoutClip === 0 || withoutClip === groups.length, '有 ' + withoutClip + ' 步缺少视频');
  }

  /** 列出放映时要显示的全部静态画面，按首次出现的顺序去重；有视频的组只需要起止画面。 */
  function listFrames(manifest) {
    const frames = new Set();
    manifest.slides.forEach((slide) => {
      frames.add(slide.initialFrame);
      slide.groups.forEach((group) => {
        if (group.clip) frames.add(group.clip.startFrame).add(group.clip.endFrame);
        else group.segments.forEach((segment) => frames.add(segment.frame));
      });
    });
    return Array.from(frames);
  }

  function listClips(manifest) {
    const groups = manifest.slides.flatMap((slide) => slide.groups).filter((group) => group.clip);
    return Array.from(new Set(groups.flatMap((group) => [group.clip.forward, group.clip.reverse])));
  }

  function planGroup(group) {
    const segments = group.segments
      .map((segment, order) => ({ segment, order }))
      .sort((a, b) => a.segment.delayMs - b.segment.delayMs || a.order - b.order)
      .map((entry) => entry.segment);
    return {
      segments,
      totalMs: Math.max(...segments.map((segment) => segment.delayMs + segment.durationMs)),
      clip: group.clip || null,
      finalFrame: group.clip ? group.clip.endFrame : segments[segments.length - 1].frame
    };
  }

  /**
   * hooks.onChange(state)、hooks.onError(error) 为合同回调；
   * hooks.groupDwellMs / slideDwellMs 是自动播放在组间与换页前的停留时间；
   * hooks.reducedMotion 为真时淡入改为直接出现，有视频的组直接切换到检查点；
   * hooks.readClipTime() 返回正在播放的视频位置（毫秒），尚未就绪时返回 null。
   *
   * 有视频的组由外部播放 state.clip 指定的文件，播完调用 clipEnded，出错调用 markClipFailed；
   * 每个视频须先用 setClipInfo 登记实测信息，未登记或不符合清单的视频不会播放。
   */
  function createPlayer(manifest, hooks) {
    validateManifest(manifest);
    const options = hooks || {};
    const onChange = options.onChange || function () {};
    const onError = options.onError || function () {};
    const readClipTime = options.readClipTime || (() => null);
    const groupDwellMs = isDuration(options.groupDwellMs) ? options.groupDwellMs : DEFAULT_GROUP_DWELL_MS;
    const slideDwellMs = isDuration(options.slideDwellMs) ? options.slideDwellMs : DEFAULT_SLIDE_DWELL_MS;
    const slides = manifest.slides.map((slide) => ({
      initialFrame: slide.initialFrame,
      transition: slide.transition || null,
      groups: slide.groups.map(planGroup)
    }));
    const lastSlideIndex = slides.length - 1;
    const failedFrames = new Set();
    const clipDurations = new Map();
    const failedClips = new Map();
    const expectedClipMs = new Map(manifest.slides.flatMap((slide) => slide.groups).filter((group) => group.clip)
      .flatMap(({ clip }) => [[clip.forward, clip.durationMs], [clip.reverse, clip.durationMs]]));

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
    // { id, file, direction: forward | reverse, fromMs }；倒放期间 completedGroups 已是倒放后的步数
    let activeClip = null;
    let clipSerial = 0;
    let clipWatch = null;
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
        clip: activeClip && { ...activeClip },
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
      activeClip = null;
      if (nextPhase !== 'error') error = null;
    }

    function fail(code, file, groupNumber, problem) {
      auto = false;
      const checkpoint = checkpointFrame();
      layers = failedFrames.has(checkpoint) ? [] : solid(checkpoint);
      enterPhase('error');
      error = {
        code,
        file,
        slideNumber: slideIndex + 1,
        groupNumber,
        message: '第 ' + (slideIndex + 1) + ' 页' + (groupNumber ? '第 ' + groupNumber + ' 步' : '') + '的' + problem
      };
      emit();
      onError(error);
    }

    const failFrame = (frame, groupNumber) => fail('frame-missing', frame, groupNumber, '画面无法载入');

    /** 视频无法播放时留在出发的一侧：正放停在组开始前，倒放停在组完成后。 */
    function failClip(direction, file, reason) {
      const groupNumber = completedGroups + 1;
      if (direction === 'reverse') completedGroups += 1;
      fail('clip-' + reason, file, groupNumber, (direction === 'reverse' ? '倒放视频' : '视频') + CLIP_PROBLEMS[reason]);
    }

    /** 停在当前检查点；自动播放时进入停留阶段。 */
    function rest() {
      const frame = checkpointFrame();
      if (failedFrames.has(frame)) { failFrame(frame, completedGroups || null); return; }
      layers = solid(frame);
      if (isAtEnd()) { auto = false; enterPhase('ended'); } else enterPhase(auto ? 'dwell' : 'idle');
      emit();
    }

    function playClip(direction, fromMs) {
      const { clip } = currentSlide().groups[completedGroups];
      const file = clip[direction];
      const missing = [clip.startFrame, clip.endFrame].find((frame) => failedFrames.has(frame));
      if (missing) {
        const groupNumber = completedGroups + 1;
        if (direction === 'reverse') completedGroups += 1;
        failFrame(missing, groupNumber);
        return;
      }
      if (!clipDurations.has(file)) { failClip(direction, file, failedClips.get(file) || 'load'); return; }
      layers = solid(direction === 'forward' ? clip.startFrame : clip.endFrame);
      enterPhase('group');
      clipSerial += 1;
      activeClip = { id: clipSerial, file, direction, fromMs };
      clipWatch = { timeMs: null, tickedAt: null, idleMs: 0 };
      emit();
    }

    function startGroup() {
      const group = currentSlide().groups[completedGroups];
      if (group.clip) {
        if (reducedMotion) { completedGroups += 1; rest(); } else playClip('forward', 0);
        return;
      }
      const missing = group.segments.find((segment) => failedFrames.has(segment.frame));
      if (missing) { failFrame(missing.frame, completedGroups + 1); return; }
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

    /** 让进行中的动画立即到达本组完成后的检查点。 */
    function finishGroup() {
      if (phase === 'group') completedGroups += 1;
      rest();
    }

    /** 让进行中的动画立即到达它正前往的检查点。 */
    function settle() {
      if (activeClip && activeClip.direction === 'reverse') rest(); else finishGroup();
    }

    function watchClip(now) {
      const timeMs = readClipTime();
      const stepMs = clipWatch.tickedAt === null ? 0 : Math.min(CLIP_STALL_STEP_MS, Math.max(0, now - clipWatch.tickedAt));
      const idleMs = timeMs === clipWatch.timeMs ? clipWatch.idleMs + stepMs : 0;
      clipWatch = { timeMs, tickedAt: now, idleMs };
      if (idleMs >= CLIP_STALL_MS) markClipFailed(activeClip.file, 'stalled');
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
      if (activeClip) { watchClip(now); return; }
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
      if (phase === 'group' || phase === 'transition') { finishGroup(); return; }
      if (phase === 'error') { rest(); if (phase === 'error') return; }
      advance();
    }

    /** 正放途中回退：从倒放视频中与当前画面对应的位置接着倒放。 */
    function reverseActiveClip() {
      const { clip } = currentSlide().groups[completedGroups];
      const playedMs = readClipTime() || 0;
      if (playedMs < CLIP_FRAME_MS) { rest(); return; }
      playClip('reverse', Math.max(0, (clipDurations.get(clip.reverse) || 0) - playedMs));
    }

    function previous() {
      if (phase === 'disposed') return;
      stopReason = null;
      if (activeClip && activeClip.direction === 'forward') { reverseActiveClip(); return; }
      if (phase !== 'group') {
        if (completedGroups > 0) {
          completedGroups -= 1;
          if (currentSlide().groups[completedGroups].clip && !reducedMotion) { playClip('reverse', 0); return; }
        } else if (slideIndex > 0) {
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
      if (activeGroup && !activeGroup.clip && activeGroup.segments.some((segment) => segment.frame === frame)) failFrame(frame, completedGroups + 1);
      else if (checkpointFrame() === frame) failFrame(frame, completedGroups || null);
    }

    /** 画面重新载入成功后调用；若正停在该画面的错误上则恢复到检查点。 */
    function clearFrameFailure(frame) {
      if (phase === 'disposed' || !failedFrames.delete(frame)) return;
      if (phase === 'error' && error.file === frame) rest();
    }

    function markClipFailed(file, reason) {
      if (phase === 'disposed') return;
      clipDurations.delete(file);
      failedClips.set(file, reason);
      if (activeClip && activeClip.file === file) failClip(activeClip.direction, file, reason);
    }

    /** 登记实测的 { durationMs, width, height, seekable }；返回不符合清单的原因，符合时返回 null。 */
    function setClipInfo(file, info) {
      if (phase === 'disposed' || !expectedClipMs.has(file)) return null;
      const isExpectedLength = Math.abs(info.durationMs - expectedClipMs.get(file)) <= CLIP_DURATION_TOLERANCE_MS;
      const reason = info.width !== manifest.width || info.height !== manifest.height ? 'size'
        : !isExpectedLength ? 'duration' : !info.seekable ? 'seek' : null;
      if (reason) { markClipFailed(file, reason); return reason; }
      clipDurations.set(file, info.durationMs);
      failedClips.delete(file);
      if (phase === 'error' && error.file === file) rest();
      return null;
    }

    /** 视频自然播完；提前结束说明文件不完整。 */
    function clipEnded(id, timeMs) {
      if (!activeClip || activeClip.id !== id) return;
      const { file } = activeClip;
      if (timeMs < clipDurations.get(file) - CLIP_DURATION_TOLERANCE_MS) markClipFailed(file, 'duration');
      else settle();
    }

    function setReducedMotion(enabled) {
      reducedMotion = Boolean(enabled);
      if (reducedMotion && activeClip) settle();
    }

    function dispose() {
      auto = false;
      enterPhase('disposed');
      layers = [];
      failedFrames.clear();
      failedClips.clear();
      clipDurations.clear();
    }

    layers = solid(checkpointFrame());
    if (isAtEnd()) phase = 'ended';

    return {
      next, previous, goToSlide, setAutoPlay, tick, stop, dispose, getState,
      markFrameFailed, clearFrameFailure, setReducedMotion,
      setClipInfo, markClipFailed, clipEnded, getFailedClips: () => Array.from(failedClips.keys())
    };
  }

  return { createPlayer, listFrames, listClips, validateManifest };
}));
