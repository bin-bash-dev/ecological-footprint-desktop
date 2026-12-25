/* 课件目录与放映界面：DOM、资源载入、键盘与全屏。步骤规则在 courseware_player.js，视频元素在 clip_player.js。 */
(function () {
  'use strict';
  const EFDesktop = window.EFDesktop = window.EFDesktop || {};
  const byId = (id) => document.getElementById(id);
  const FULLSCREEN_IDLE_MS = 2500;
  const FULLSCREEN_EXIT_GUARD_MS = 300;
  const NOTICE_MS = 6000;
  const MAX_PIPS = 12;
  const CLIP_PROBE_CONCURRENCY = 4;
  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

  const home = byId('home');
  const playerView = byId('player');
  const stage = byId('stage');
  const canvas = byId('screen');
  const context = canvas.getContext('2d');
  const bar = byId('bar');

  /** 当前放映：{ deck, manifest, baseUrl, player, clips, images, frameRequest }；为 null 时显示目录。 */
  let session = null;
  const openButtons = new Map();
  let noticeTimer = 0;
  let quietTimer = 0;
  let fullscreenExitedAt = -Infinity;

  /* ---------- 目录 ---------- */

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** 让中文标题只在词与词之间换行。 */
  function breakableWords(text) {
    if (!window.Intl || !Intl.Segmenter) return [text];
    const words = Array.from(new Intl.Segmenter('zh', { granularity: 'word' }).segment(text));
    return words.flatMap(({ segment, isWordLike }, index) => (index > 0 && isWordLike ? [element('wbr'), segment] : [segment]));
  }

  function renderBuildInfo() {
    const build = EFDesktop.build;
    byId('build-info').textContent = build && build.version ? '版本 ' + build.version : '版本信息缺失';
  }

  function catalogProblem(catalog) {
    if (!catalog) return ['没有找到课件目录', '缺少 courseware/catalog.js，请重新安装或重新构建。计算器仍可使用。'];
    if (catalog.schema !== 1 || !Array.isArray(catalog.decks)) return ['课件目录无法识别', '目录格式与当前版本不匹配。计算器仍可使用。'];
    if (catalog.decks.length === 0) return ['目录里还没有课件', '计算器仍可使用。'];
    return null;
  }

  function renderThumbnail(deck) {
    const frame = element('span', 'deck-thumbnail');
    const showMissing = () => frame.replaceChildren(element('span', 'deck-thumbnail-missing', '缩略图缺失'));
    if (!deck.thumbnail) { showMissing(); return frame; }
    const image = element('img');
    image.alt = '';
    image.addEventListener('error', showMissing);
    image.src = deck.thumbnail;
    frame.append(image);
    return frame;
  }

  function renderDeck(deck) {
    const item = element('li', 'deck');
    const body = element('div', 'deck-body');
    const title = element('h3', 'deck-title');
    title.append(...breakableWords(deck.title));
    body.append(title);
    body.append(element('p', 'deck-meta', deck.slideCount + ' 页 · ' + deck.clickGroupCount + ' 步动画'));
    const substituted = (deck.fonts || []).filter((font) => font.status === 'substituted');
    if (substituted.length) {
      const names = substituted.map((font) => font.name + (font.replacement ? ' → ' + font.replacement : ''));
      body.append(element('p', 'deck-fonts', '字体已替换：' + names.join('、')));
    }
    const open = element('button', 'deck-open', '开始放映');
    open.type = 'button';
    open.setAttribute('aria-label', '开始放映：' + deck.title);
    open.addEventListener('click', () => { if (!session) startDeck(deck); });
    openButtons.set(deck, open);
    body.append(open);
    item.append(renderThumbnail(deck), body);
    return item;
  }

  function renderCatalog() {
    const problem = catalogProblem(EFDesktop.catalog);
    const empty = byId('deck-empty');
    empty.hidden = !problem;
    if (problem) empty.replaceChildren(element('p', 'deck-empty-title', problem[0]), element('p', '', problem[1]));
    else {
      byId('deck-list').replaceChildren(...EFDesktop.catalog.decks.map(renderDeck));
      byId('deck-select').replaceChildren(...EFDesktop.catalog.decks.map((deck) => {
        const option = element('option', '', deck.title);
        option.value = deck.id;
        return option;
      }));
    }
  }

  function showHomeAlert(message) {
    const alert = byId('home-alert');
    alert.textContent = message;
    alert.hidden = !message;
  }

  /* ---------- 载入 ---------- */

  function loadManifest(deck) {
    const loaded = () => EFDesktop.manifests && EFDesktop.manifests[deck.id];
    if (loaded()) return Promise.resolve(loaded());
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = deck.manifest;
      script.onload = () => {
        script.remove();
        if (loaded()) resolve(loaded()); else reject(new Error('课件清单没有内容：' + deck.manifest));
      };
      script.onerror = () => { script.remove(); reject(new Error('课件清单无法载入：' + deck.manifest)); };
      document.head.append(script);
    });
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(url));
      image.src = url;
    });
  }

  /** 载入给定画面，成功的放入 images，返回失败的画面路径。 */
  async function loadFrames(current, frames, onProgress) {
    let settled = 0;
    const failed = [];
    await Promise.all(frames.map((frame) => loadImage(current.baseUrl + frame)
      .then((image) => { current.images.set(frame, image); }, () => { failed.push(frame); })
      .then(() => { settled += 1; onProgress(settled); })));
    return failed;
  }

  /** 核对给定视频并登记到 player，返回不能使用的视频路径。 */
  async function loadClips(current, player, files, onProgress) {
    const queue = files.slice();
    const failed = [];
    const work = async () => {
      while (queue.length && session === current) {
        const file = queue.shift();
        const problem = await EFDesktop.probeClip(current.baseUrl + file).then(
          (info) => player.setClipInfo(file, info),
          ({ reason }) => { player.markClipFailed(file, reason); return reason; });
        if (problem) failed.push(file);
        onProgress();
      }
    };
    await Promise.all(Array.from({ length: CLIP_PROBE_CONCURRENCY }, work));
    return failed;
  }

  function createClips(current) {
    return EFDesktop.createClipPlayer({
      urlOf: (file) => current.baseUrl + file,
      onEnded: (id, timeMs) => { if (session === current) current.player.clipEnded(id, timeMs); },
      onFailed: (file, reason) => { if (session === current) current.player.markClipFailed(file, reason); }
    });
  }

  async function startDeck(deck) {
    showHomeAlert('');
    const current = { deck, manifest: null, baseUrl: deck.manifest.replace(/[^/]*$/, ''), player: null, clips: null, images: new Map(), frameRequest: 0 };
    current.clips = createClips(current);
    session = current;
    showPlayerView(deck);
    try {
      current.manifest = await loadManifest(deck);
      if (session !== current) return;
      const player = EFDesktop.createPlayer(current.manifest, {
        reducedMotion: reducedMotionQuery.matches,
        readClipTime: () => current.clips.getTimeMs(),
        onChange: (state) => { if (session === current) render(state); },
        onError: (error) => { if (session === current) showStageError(error); }
      });
      const frames = EFDesktop.listFrames(current.manifest);
      const clips = EFDesktop.listClips(current.manifest);
      const total = frames.length + clips.length;
      const failed = await loadFrames(current, frames, (count) => { if (session === current) showLoading(count, total); });
      let probed = 0;
      const failedClips = await loadClips(current, player, clips, () => {
        probed += 1;
        if (session === current) showLoading(frames.length + probed, total);
      });
      if (session !== current) { player.dispose(); return; }
      current.player = player;
      setUpPagePicker(current.manifest);
      hideLoading();
      fitCanvas();
      render(player.getState());
      failed.forEach((frame) => player.markFrameFailed(frame));
      const problems = [];
      if (failed.length) problems.push('缺少 ' + failed.length + ' 张画面');
      if (failedClips.length) problems.push(failedClips.length + ' 段视频无法使用');
      if (problems.length && !player.getState().error) showNotice(problems.join('，') + '，放映到该处会停止');
    } catch (error) {
      if (session !== current) return;
      closeDeck();
      showHomeAlert('《' + deck.title + '》打不开。' + error.message);
    }
  }

  async function retryFailedFiles() {
    const current = session;
    if (!current || !current.player) return;
    const missing = EFDesktop.listFrames(current.manifest).filter((frame) => !current.images.has(frame));
    byId('retry').disabled = true;
    await loadFrames(current, missing, () => {});
    await loadClips(current, current.player, current.player.getFailedClips(), () => {});
    byId('retry').disabled = false;
    if (session !== current) return;
    missing.filter((frame) => current.images.has(frame)).forEach((frame) => current.player.clearFrameFailure(frame));
    const { error } = current.player.getState();
    if (error) showStageError(error, '仍然无法使用：'); else stage.focus();
  }

  /* ---------- 放映画面 ---------- */

  function showPlayerView(deck) {
    home.hidden = true;
    playerView.hidden = false;
    playerView.classList.add('is-loading');
    document.title = deck.title + ' · 生态足迹课堂';
    byId('deck-select').value = deck.id;
    byId('stage-error').hidden = true;
    context.clearRect(0, 0, canvas.width, canvas.height);
    showNotice('');
    showLoading(0, 0);
    stage.focus();
  }

  function showLoading(count, total) {
    byId('loading').hidden = false;
    byId('loading-text').textContent = total ? '正在载入课件 ' + count + ' / ' + total : '正在载入课件';
    const progress = byId('loading-progress');
    if (total) { progress.max = total; progress.value = count; } else progress.removeAttribute('value');
  }

  function hideLoading() {
    byId('loading').hidden = true;
    playerView.classList.remove('is-loading');
  }

  function endSession() {
    const current = session;
    session = null;
    cancelAnimationFrame(current.frameRequest);
    current.clips.dispose();
    if (current.player) current.player.dispose();
    return current;
  }

  function switchDeck(id) {
    const deck = EFDesktop.catalog.decks.find((candidate) => candidate.id === id);
    if (!session || !deck || deck === session.deck) return;
    endSession();
    startDeck(deck);
  }

  function closeDeck() {
    if (!session) return;
    const { deck } = endSession();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    hideLoading();
    showNotice('');
    playerView.hidden = true;
    home.hidden = false;
    document.title = '生态足迹课堂';
    openButtons.get(deck).focus();
  }

  function fitCanvas() {
    if (!session || !session.player) return;
    const { width, height } = session.manifest;
    const scale = Math.min(stage.clientWidth / width, stage.clientHeight / height);
    if (!(scale > 0)) return;
    // 向上取整，避免全屏时边缘露出一像素底色
    canvas.style.width = Math.ceil(width * scale) + 'px';
    canvas.style.height = Math.ceil(height * scale) + 'px';
    // 按实际显示像素绘制，投影分辨率低于原图时文字更清晰
    const density = Math.min(scale * window.devicePixelRatio, 1);
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    paint(session.player.getState());
  }

  function paint(state) {
    context.globalAlpha = 1;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    const video = state.clip && session.clips.getDrawable();
    if (video) { context.drawImage(video, 0, 0, canvas.width, canvas.height); return; }
    state.layers.forEach((layer) => {
      const image = session.images.get(layer.frame);
      if (!image) return;
      context.globalAlpha = layer.opacity;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    });
  }

  /** 提前解码下一步的画面，避免动画首帧卡顿。 */
  function warmUpcomingFrames(state) {
    const { slides } = session.manifest;
    const group = slides[state.slideIndex].groups[state.completedGroups];
    const nextSlide = slides[state.slideIndex + 1];
    const groupFrames = group && (group.clip ? [group.clip.endFrame] : group.segments.map((segment) => segment.frame));
    const frames = groupFrames || (nextSlide ? [nextSlide.initialFrame] : []);
    frames.forEach((frame) => {
      const image = session.images.get(frame);
      if (image) image.decode().catch(() => {});
    });
  }

  /** 当前组的正放与倒放、上一组的倒放、下一组的正放。 */
  function nearbyClips(state) {
    const { slides } = session.manifest;
    const { groups } = slides[state.slideIndex];
    const nextSlide = slides[state.slideIndex + 1];
    const at = (group, direction) => (group && group.clip ? [group.clip[direction]] : []);
    const current = groups[state.completedGroups];
    const following = groups[state.completedGroups + 1] || (nextSlide && nextSlide.groups[0]);
    return [...at(current, 'forward'), ...at(current, 'reverse'), ...at(groups[state.completedGroups - 1], 'reverse'), ...at(following, 'forward')];
  }

  function syncClips(state) {
    const { clips, player: current } = session;
    if (state.clip) clips.play(state.clip); else clips.stop();
    const unusable = current.getFailedClips();
    clips.prepare(reducedMotionQuery.matches ? [] : nearbyClips(state).filter((file) => !unusable.includes(file)));
  }

  function render(state) {
    if (!session || !session.player) return;
    syncClips(state);
    paint(state);
    if (!state.error) byId('stage-error').hidden = true;
    if (state.stopReason === 'blur') showNotice('窗口失去焦点，放映已停在当前步骤');
    renderControls(state);
    if (!state.playing) warmUpcomingFrames(state);
    scheduleTick(state);
  }

  function scheduleTick(state) {
    const current = session;
    if (current.frameRequest || !(state.playing || state.phase === 'dwell')) return;
    current.frameRequest = requestAnimationFrame(() => {
      current.frameRequest = 0;
      if (session !== current) return;
      current.player.tick(performance.now());
      const latest = current.player.getState();
      if (latest.clip) paint(latest);
      scheduleTick(latest);
    });
  }

  function setUpPagePicker(manifest) {
    byId('page-select').replaceChildren(...manifest.slides.map((slide, index) => {
      const option = element('option', '', '第 ' + (index + 1) + ' / ' + manifest.slides.length + ' 页');
      option.value = String(index + 1);
      return option;
    }));
  }

  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

  function renderControls(state) {
    const isReversing = Boolean(state.clip) && state.clip.direction === 'reverse';
    const reached = state.activeGroupIndex === null || isReversing ? state.completedGroups : state.activeGroupIndex + 1;
    const stepText = state.groupCount ? '步骤 ' + reached + ' / ' + state.groupCount : '本页无动画';
    byId('page-select').value = String(state.slideNumber);
    setText(byId('steps-text'), stepText);
    renderPips(state.groupCount, reached);
    byId('previous').setAttribute('aria-disabled', String(state.slideIndex === 0 && state.completedGroups === 0 && !state.playing));
    byId('next').setAttribute('aria-disabled', String(state.ended));
    byId('auto').setAttribute('aria-pressed', String(state.auto));
    const position = '第 ' + state.slideNumber + ' 页，共 ' + state.slideCount + ' 页，' + stepText;
    canvas.setAttribute('aria-label', session.deck.title + '，' + position);
    if (!state.playing) setText(byId('position'), position);
  }

  function renderPips(count, reached) {
    const pips = byId('pips');
    const shown = count > MAX_PIPS ? 0 : count;
    while (pips.children.length > shown) pips.lastElementChild.remove();
    while (pips.children.length < shown) pips.append(element('span'));
    Array.from(pips.children).forEach((pip, index) => pip.classList.toggle('is-done', index < reached));
  }

  function showStageError(error, prefix) {
    byId('stage-error-title').textContent = error.message;
    byId('stage-error-file').textContent = (prefix || (error.code === 'frame-missing' ? '缺少文件：' : '文件：')) + session.baseUrl + error.file;
    byId('stage-error').hidden = false;
    showNotice('');
  }

  function showNotice(message) {
    clearTimeout(noticeTimer);
    setText(byId('notice'), message);
    if (message) noticeTimer = setTimeout(() => showNotice(''), NOTICE_MS);
  }

  /* ---------- 操作 ---------- */

  const player = () => session && session.player;

  const commands = {
    next() {
      if (player().getState().ended) { showNotice('已经是最后一步'); return; }
      showNotice('');
      player().next();
    },
    previous() { showNotice(''); player().previous(); },
    first() { showNotice(''); player().goToSlide(1); },
    last() { showNotice(''); player().goToSlide(session.manifest.slides.length); },
    auto() {
      const { auto, ended } = player().getState();
      if (ended) { showNotice('已经播放到最后，按 Home 回到第一页'); return; }
      showNotice('');
      player().setAutoPlay(!auto);
    },
    fullscreen: toggleFullscreen
  };

  function run(name) { if (player()) commands[name](); }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await playerView.requestFullscreen();
    } catch (error) {
      showNotice('当前窗口无法进入全屏');
    }
  }

  function onFullscreenChange() {
    const active = Boolean(document.fullscreenElement);
    if (!active) fullscreenExitedAt = performance.now();
    playerView.classList.toggle('is-fullscreen', active);
    setText(byId('fullscreen-text'), active ? '退出全屏' : '全屏');
    revealBar();
  }

  function revealBar() {
    playerView.classList.remove('is-quiet');
    clearTimeout(quietTimer);
    if (document.fullscreenElement) quietTimer = setTimeout(() => playerView.classList.add('is-quiet'), FULLSCREEN_IDLE_MS);
  }

  // 中文输入法开启时 event.key 可能是 Process，因此用物理键位 event.code
  const KEY_COMMANDS = {
    Space: 'next', ArrowRight: 'next', ArrowLeft: 'previous', Backspace: 'previous',
    Home: 'first', End: 'last', KeyF: 'fullscreen', KeyA: 'auto'
  };

  function onKeyDown(event) {
    if (!session || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.code === 'Escape') {
      event.preventDefault();
      if (event.repeat) return;
      // 部分 WebView 先自行退出全屏再派发 Esc，此时不应连带关闭课件
      if (performance.now() - fullscreenExitedAt < FULLSCREEN_EXIT_GUARD_MS) return;
      if (document.fullscreenElement) toggleFullscreen(); else closeDeck();
      return;
    }
    const command = KEY_COMMANDS[event.code];
    if (!command) return;
    if (event.target.closest('select')) return;
    if (event.code === 'Space' && event.target.closest('button')) return;
    event.preventDefault();
    if (event.repeat) return;
    run(command);
  }

  function bindControl(id, action) {
    byId(id).addEventListener('click', (event) => {
      action();
      // 鼠标点击后交还焦点，否则空格会重复触发刚点过的按钮
      if (event.detail > 0 && session) stage.focus();
    });
  }

  function bindEvents() {
    ['next', 'previous', 'auto', 'fullscreen'].forEach((name) => bindControl(name, () => run(name)));
    bindControl('exit', closeDeck);
    bindControl('retry', retryFailedFiles);
    byId('deck-select').addEventListener('change', (event) => {
      switchDeck(event.target.value);
      stage.focus();
    });
    byId('page-select').addEventListener('change', (event) => {
      showNotice('');
      if (player()) player().goToSlide(Number(event.target.value));
      stage.focus();
    });
    stage.addEventListener('click', (event) => {
      if (!event.target.closest('.stage-panel')) run('next');
    });
    // 打开列表又没有改选时不会触发 change，鼠标回到画面即交还焦点
    stage.addEventListener('pointermove', () => { if (document.activeElement.closest('.bar select')) stage.focus(); });
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    playerView.addEventListener('pointermove', revealBar);
    bar.addEventListener('focusin', revealBar);
    const stopForBlur = () => { if (player()) player().stop('blur'); };
    window.addEventListener('blur', stopForBlur);
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopForBlur(); });
    reducedMotionQuery.addEventListener('change', (event) => { if (player()) player().setReducedMotion(event.matches); });
    new ResizeObserver(fitCanvas).observe(stage);
  }

  renderBuildInfo();
  renderCatalog();
  bindEvents();
}());
