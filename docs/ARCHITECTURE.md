# 桌面端架构与协作合同

## 边界

- `upstream/ecological-footprint/` 是只读上游 submodule，任何代理不得在其中编辑文件。
- `web/` 是唯一前端源码目录，由 uiux 角色负责；使用传统 HTML/CSS/JavaScript，不使用 npm、打包器、CDN、fetch 或运行时网络请求。
- `courseware/` 与 `scripts/courseware_build.py` 由 executor 角色负责；`scripts/prepare_frontend.py`、Go、CI 和集成由 Lead 负责。
- 所有删除仅限明确文件；禁止递归删除。构建输出通过文件清单清理，不能 `rm -rf`、`Remove-Item -Recurse` 或 `shutil.rmtree`。

## 构建数据流

1. `scripts/courseware_build.py --catalog courseware/catalog.json --output build/courseware` 把 PPTX 转为 `catalog.js`、每套课件的 `manifest.js` 和 WebP 帧。
2. `scripts/prepare_frontend.py` 将上游 `calculator/`、`web/` 和 `build/courseware/` 暂存到 `build/frontend/`。
3. 准备脚本只在构建副本的 `calculator/index.html` 注入 `../desktop-bridge.css` 与 `../desktop-bridge.js`，使计算器以主文档运行并可返回课件。
4. MyGo 将 `build/frontend/` 整体嵌入单个 exe。

## 全局 JavaScript 合同

所有脚本采用传统 IIFE/UMD，浏览器全局为 `window.EFDesktop`，Node 单元测试可使用 `module.exports`。

- `desktop-version.js`：`EFDesktop.build = { version, revision, upstreamVersion, upstreamSha }`。根 `web/index.html` 必须在 `app.js` 前以 `<script src="desktop-version.js"></script>` 引入。
- `courseware/catalog.js`：`EFDesktop.catalog = { schema: 1, decks: [...] }`。根页面必须在 `app.js` 前以 `<script src="courseware/catalog.js"></script>` 引入。
- 每套课件的 `manifest.js`：初始化 `EFDesktop.manifests = EFDesktop.manifests || {}`，再写入 `EFDesktop.manifests[id] = manifest`。前端可用动态 `<script>` 加载，不得 fetch JSON。
- `web/courseware_player.js` 导出纯时间轴控制器工厂 `createPlayer(manifest, hooks)`；DOM 与全屏逻辑留在 `web/app.js` 或其他前端文件。

## Catalog

源 `courseware/catalog.json`：

```json
{
  "schema": 1,
  "decks": [
    { "id": "stable-ascii-id", "title": "中文标题", "source": "sources/deck.pptx" }
  ]
}
```

生成 `catalog.js` 的每个 deck：

```json
{
  "id": "stable-ascii-id",
  "title": "中文标题",
  "source": { "name": "deck.pptx", "sha256": "64-lowercase-hex" },
  "manifest": "courseware/stable-ascii-id/manifest.js",
  "thumbnail": "courseware/stable-ascii-id/thumbnail.webp",
  "slideCount": 4,
  "clickGroupCount": 13,
  "fonts": [{ "name": "字体", "status": "available | substituted", "replacement": "可选" }]
}
```

## Manifest

```json
{
  "schema": 1,
  "id": "stable-ascii-id",
  "title": "中文标题",
  "source": { "name": "deck.pptx", "sha256": "64-lowercase-hex" },
  "width": 1920,
  "height": 1080,
  "slides": [
    {
      "id": "slide-1",
      "number": 1,
      "initialFrame": "frames/slide-001-000.webp",
      "transition": { "effect": "fade", "durationMs": 500 },
      "groups": [
        {
          "id": "slide-1-group-1",
          "trigger": "click",
          "segments": [
            {
              "frame": "frames/slide-001-001.webp",
              "effect": "fade | appear",
              "delayMs": 0,
              "durationMs": 400
            }
          ]
        }
      ]
    }
  ]
}
```

- 帧路径相对于该课件 manifest 所在目录。
- `initialFrame` 是该页所有入场动画之前的状态；每个 segment 的 frame 是该时间点的完整可见状态。
- 一组内的 `delayMs` 相对组开始，段按时间排序；组内效果全部结束后才等待点击。自动播放由前端按同一状态机继续触发下一组。
- 没有动画的页 `groups: []`。资源加载失败必须显式报错，不能跳过后继续假装完整。

## 视频课件扩展

仓库只提交原始 PPTX 与 `courseware/catalog.json`，所有静态帧和正反向视频都在 GitHub CI 编译时生成，`build/courseware` 不作为发布源提交。

每个点击组除原有 `segments` 外，必须携带一个 `clip`，用于发布版视频放映；`segments` 继续用于源动画数量、延迟和内容审计。

```json
{
  "forward": "clips/slide-001-group-001-forward.webm",
  "reverse": "clips/slide-001-group-001-reverse.webm",
  "durationMs": 1210,
  "startFrame": "frames/slide-001-000.webp",
  "endFrame": "frames/slide-001-001.webp"
}
```

- `forward/reverse` 是同一点击组的预渲染 VP9 WebM，无音轨，1920×1080、30fps；反向文件是正向视频的逐帧倒序，不使用负 `playbackRate`。
- `durationMs` 为 `max(segment.delayMs + segment.durationMs)`；`startFrame/endFrame` 分别是组开始前和全部组内效果完成后的静态可见状态。
- 点击下一组从 0 播放 forward；播放中回退从当前时间点对应的 reverse 位置继续倒放。组完成后回退从 reverse 起点播放上一组。播放中下一步先收束到本组终点。
- forward/reverse 结束后分别显示 `endFrame/startFrame`。减少动态效果模式只切换静态检查点，不播放视频。
- 前端可为旧 fixture 保留帧动画模式，但发布课件必须有 20 个 forward 和 20 个 reverse；缺失、解码失败或时长不符必须停止并报错，不能静默回退成丢动画的静态放映。
- 自动播放仍在组间停留 1.2 秒、换页前停留 3 秒；这些停留不属于视频时长。
- 两套课件在目录中独立选择，放映页也提供课件切换控件；切换时停止当前视频并进入目标课件第一页初始状态，不混用两套课件的播放位置。

## 播放器行为

- `next()`：空闲时启动下一点击组；组结束后停在下一边界。无剩余组时进入下一页。
- `previous()`：取消当前动画并恢复上一可见检查点，再回退一组；必要时返回上一页最后状态。
- `goToSlide(number)`：进入指定页初始状态。
- `setAutoPlay(boolean)`：开启后自动触发后续点击组与页面；关闭后在当前组结束处暂停。
- `tick(now)` 使用 `performance.now()` 毫秒时间，不在核心状态机直接操作 DOM 或计时器。
- hooks 至少包含 `onChange(state)` 与 `onError(error)`；状态包含页、组、活动段、可见帧、是否播放、是否自动和是否结束。

## 前端导航与可访问性

- 根页面提供课件目录和“打开计算器”入口，计算器地址为 `calculator/index.html`。
- `web/desktop-bridge.js` 在计算器主文档创建明显的“返回课件”链接，目标为 `../index.html`；打印时隐藏。
- 空格/右键/点击下一组，左键/Backspace 回退，Home/End 首尾页，F 全屏，Esc 退出，A 自动播放。控制栏事件不得穿透。
- 所有按钮有中文可访问名称，键盘焦点清晰，页面在 1366×768 与 1920×1080 可用；尊重减少动态效果偏好，但不得破坏手动逐步状态。
- uiux 提供 Node 状态机测试、浏览器交互检查与 Before/After 截图；课件无旧版 Before 时提供源静态渲染和最终 After。

## 发布版本

显示版本和 tag 为 `<upstreamVersion>-r<revision>`。上游版本变化时 CI 将 revision 重置为 1；同上游版本的桌面或课件更新必须手工递增 `desktop-revision.txt`。已有 tag/Release 不可移动或覆盖。
