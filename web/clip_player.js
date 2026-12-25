/* 组视频播放：保管少量预备好的 <video>，从指定位置播放，并给出可绘制的画面。何时播放由 courseware_player.js 决定。 */
(function () {
  'use strict';
  const EFDesktop = window.EFDesktop = window.EFDesktop || {};
  const PROBE_TIMEOUT_MS = 15000;
  const SEEK_TOLERANCE_MS = 50;

  function createVideo(url, preload) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = preload;
    video.src = url;
    return video;
  }

  /** 清空 src 才会立即归还解码器；调用前须先解除监听，否则会收到清空引起的事件。 */
  function releaseVideo(video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  const failureReason = (video) => (video.error && video.error.code === MediaError.MEDIA_ERR_DECODE ? 'decode' : 'load');

  /** 读取视频的实测信息；失败时以 { reason } 拒绝。 */
  function probeClip(url) {
    return new Promise((resolve, reject) => {
      const video = createVideo(url, 'metadata');
      const listening = new AbortController();
      const finish = (settle, value) => {
        listening.abort();
        clearTimeout(timer);
        releaseVideo(video);
        settle(value);
      };
      const timer = setTimeout(() => finish(reject, { reason: 'load' }), PROBE_TIMEOUT_MS);
      video.addEventListener('error', () => finish(reject, { reason: failureReason(video) }), { signal: listening.signal });
      video.addEventListener('loadedmetadata', () => {
        const { duration, seekable } = video;
        finish(resolve, {
          durationMs: duration * 1000,
          width: video.videoWidth,
          height: video.videoHeight,
          seekable: seekable.length > 0 && (duration - seekable.end(seekable.length - 1)) * 1000 <= SEEK_TOLERANCE_MS
        });
      }, { signal: listening.signal });
    });
  }

  /** options.urlOf(file)、options.onEnded(id, timeMs)、options.onFailed(file, reason)。 */
  function createClipPlayer(options) {
    const entries = new Map();
    // { id, entry, ready }；ready 之前画面还没有定位好，不能绘制
    let active = null;
    // 换到倒放视频时，用它停住的画面垫底，直到新视频的首帧就绪
    let heldEntry = null;

    function release(entry) {
      entries.delete(entry.file);
      entry.listening.abort();
      releaseVideo(entry.video);
    }

    function acquire(file) {
      if (entries.has(file)) return entries.get(file);
      const entry = { file, video: createVideo(options.urlOf(file), 'auto'), listening: new AbortController() };
      const { signal } = entry.listening;
      entry.video.addEventListener('ended', () => {
        if (active && active.entry === entry && active.ready) options.onEnded(active.id, entry.video.currentTime * 1000);
      }, { signal });
      entry.video.addEventListener('error', () => {
        const reason = failureReason(entry.video);
        if (heldEntry === entry) heldEntry = null;
        release(entry);
        options.onFailed(file, reason);
      }, { signal });
      entries.set(file, entry);
      return entry;
    }

    const once = (entry, event) => new Promise((resolve) => {
      entry.video.addEventListener(event, resolve, { once: true, signal: entry.listening.signal });
    });

    async function start(playback, fromMs) {
      const { entry } = playback;
      const { video } = entry;
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) await once(entry, 'loadeddata');
      if (active !== playback) return;
      if (video.seeking || Math.abs(video.currentTime * 1000 - fromMs) > 1) {
        video.currentTime = fromMs / 1000;
        await once(entry, 'seeked');
        if (active !== playback) return;
        if (Math.abs(video.currentTime * 1000 - fromMs) > SEEK_TOLERANCE_MS) { options.onFailed(entry.file, 'seek'); return; }
      }
      playback.ready = true;
      heldEntry = null;
      try {
        await video.play();
      } catch (error) {
        if (active === playback && error.name !== 'AbortError') options.onFailed(entry.file, 'load');
      }
    }

    function play(clip) {
      if (active && active.id === clip.id) return;
      if (active) {
        active.entry.video.pause();
        if (active.ready) heldEntry = active.entry;
      }
      active = { id: clip.id, entry: acquire(clip.file), ready: false };
      start(active, clip.fromMs);
    }

    function stop() {
      if (active) active.entry.video.pause();
      active = null;
      heldEntry = null;
    }

    /** 预先缓冲接下来可能播放的视频，并释放其余的。 */
    function prepare(files) {
      files.forEach(acquire);
      Array.from(entries.values())
        .filter((entry) => !files.includes(entry.file) && entry !== heldEntry && !(active && active.entry === entry))
        .forEach(release);
    }

    return {
      play, stop, prepare,
      /** 当前可绘制的视频；没有时返回 null，由静态画面垫底。 */
      getDrawable() {
        const entry = active && active.ready ? active.entry : heldEntry;
        return entry ? entry.video : null;
      },
      getTimeMs: () => (active && active.ready ? active.entry.video.currentTime * 1000 : null),
      dispose() { stop(); prepare([]); }
    };
  }

  EFDesktop.probeClip = probeClip;
  EFDesktop.createClipPlayer = createClipPlayer;
}());
