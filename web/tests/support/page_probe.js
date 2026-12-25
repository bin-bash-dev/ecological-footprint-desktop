/* 在页面脚本之前注入的探针：记录画布的每次绘制与视频播放，供浏览器检查核对实际放映内容。
   instrumentPage 会被序列化后在页面里执行，不能引用外部变量。 */
'use strict';

function instrumentPage() {
  const THUMB_WIDTH = 96, THUMB_HEIGHT = 54, FPS = 30;
  const realNow = performance.now.bind(performance);
  const { clearRect, drawImage, getImageData } = CanvasRenderingContext2D.prototype;
  const play = HTMLMediaElement.prototype.play;
  const played = new Set();
  const fileOf = (source) => (source.currentSrc || source.src).replace(/^.*\/(?=(frames|clips)\/)/, '');
  const deckOf = (source) => ((source.currentSrc || source.src).match(/courseware\/([^/]+)\//) || [])[1];
  const newScratch = () => {
    const canvas = document.createElement('canvas');
    canvas.width = THUMB_WIDTH; canvas.height = THUMB_HEIGHT;
    return canvas.getContext('2d', { willReadFrequently: true });
  };
  let scratch = null;
  const thumbnail = (source) => {
    scratch = scratch || newScratch();
    drawImage.call(scratch, source, 0, 0, THUMB_WIDTH, THUMB_HEIGHT);
    return getImageData.call(scratch, 0, 0, THUMB_WIDTH, THUMB_HEIGHT).data;
  };
  const difference = (a, b) => a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / a.length;
  const event = (target, name) => new Promise((resolve, reject) => {
    target.addEventListener(name, resolve, { once: true });
    target.addEventListener('error', () => reject(new Error(name + ' 之前出错：' + target.src)), { once: true });
  });
  const loadFrame = async (url) => { const image = new Image(); image.src = url; await image.decode(); return thumbnail(image); };
  const loadVideo = async (url) => {
    const video = document.createElement('video');
    video.muted = true; video.preload = 'auto'; video.src = url;
    await event(video, 'loadeddata');
    return video;
  };
  const frameAt = async (video, index) => {
    const seeked = event(video, 'seeked');
    video.currentTime = (index + 0.5) / FPS;
    await seeked;
    return thumbnail(video);
  };

  const probe = window.__probe = {
    frozenAt: null,
    /** 每项为一次绘制：{ loading, layers: [{ kind, deck, file, opacity, timeMs, ready }] }。 */
    paints: [],
    thumbs: null,
    startCapture() { probe.thumbs = []; probe.paints = []; },
    stopCapture() { probe.thumbs = null; },
    freeze() { probe.frozenAt = realNow(); return probe.frozenAt; },
    nextFrames: () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    activeVideos: () => Array.from(played).filter((video) => !video.paused && !video.ended).map(fileOf),
    /** 等画布画到指定视频的 minMs 之后，在同一帧内执行 act；返回当时画出的位置。 */
    during: (file, minMs, act) => new Promise((resolve, reject) => {
      const deadline = realNow() + 10000;
      const check = () => {
        const last = probe.paints.length && probe.paints[probe.paints.length - 1].layers[0];
        if (last && last.file === file && last.timeMs >= minMs) {
          const reached = { timeMs: last.timeMs, paintIndex: probe.paints.length };
          act();
          resolve(reached);
        } else if (realNow() > deadline) reject(new Error('没有播放到 ' + file + ' ' + minMs + 'ms'));
        else requestAnimationFrame(check);
      };
      check();
    }),
    pressDuring: (file, minMs, code) => probe.during(file, minMs, () => {
      document.querySelector('#stage').dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
    }),
    switchDeckDuring: (file, minMs, id) => probe.during(file, minMs, () => {
      const select = document.querySelector('#deck-select');
      select.value = id;
      select.dispatchEvent(new Event('change'));
    }),
    /** 让正在播放的视频停在 minMs 附近以便截图；resume 继续。 */
    holdDuring: (file, minMs) => probe.during(file, minMs, () => {
      probe.held = Array.from(played).filter((video) => !video.paused);
      probe.held.forEach((video) => video.pause());
    }),
    resume() { probe.held.forEach((video) => play.call(video)); },
    paintDifference: (a, b) => difference(probe.thumbs[a], probe.thumbs[b]),
    /** 逐帧比较正放与倒放文件，并核对两端与静态画面；返回各项的平均色差（0–255）。 */
    async compareClip({ forward, reverse, startFrame, endFrame }) {
      const [forwardVideo, reverseVideo, start, end] = await Promise.all([loadVideo(forward), loadVideo(reverse), loadFrame(startFrame), loadFrame(endFrame)]);
      const count = Math.round(forwardVideo.duration * FPS);
      const reverseCount = Math.round(reverseVideo.duration * FPS);
      const forwardThumbs = [], reverseThumbs = [];
      for (let index = 0; index < count; index += 1) forwardThumbs.push(await frameAt(forwardVideo, index));
      for (let index = 0; index < reverseCount; index += 1) reverseThumbs.push(await frameAt(reverseVideo, index));
      const durations = [forwardVideo, reverseVideo].map((video) => video.duration * 1000);
      [forwardVideo, reverseVideo].forEach((video) => { video.removeAttribute('src'); video.load(); });
      const last = count - 1;
      return {
        count, reverseCount,
        durations,
        change: difference(start, end),
        startGap: difference(forwardThumbs[0], start),
        endGap: difference(forwardThumbs[last], end),
        mirrored: Math.max(...forwardThumbs.map((thumb, index) => (reverseThumbs[last - index] ? difference(thumb, reverseThumbs[last - index]) : 255))),
        unmirrored: Math.max(...forwardThumbs.map((thumb, index) => (reverseThumbs[index] ? difference(thumb, reverseThumbs[index]) : 255)))
      };
    }
  };

  performance.now = () => (probe.frozenAt === null ? realNow() : probe.frozenAt);
  CanvasRenderingContext2D.prototype.clearRect = function (...args) {
    probe.paints.push({ loading: document.querySelector('#player').classList.contains('is-loading'), layers: [] });
    return clearRect.apply(this, args);
  };
  CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
    const isVideo = source instanceof HTMLVideoElement;
    drawImage.call(this, source, ...args);
    probe.paints[probe.paints.length - 1].layers.push({
      kind: isVideo ? 'video' : 'frame', deck: deckOf(source), file: fileOf(source), opacity: this.globalAlpha,
      ...(isVideo ? { timeMs: source.currentTime * 1000, ready: source.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA } : {})
    });
    if (probe.thumbs) probe.thumbs[probe.paints.length - 1] = thumbnail(this.canvas);
  };
  HTMLMediaElement.prototype.play = function () { played.add(this); return play.call(this); };
}

const install = (tab) => tab.call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + instrumentPage + ')()' });

module.exports = { install };
