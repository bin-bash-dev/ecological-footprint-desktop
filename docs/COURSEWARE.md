# 课件渲染与验收记录

## 当前课件

| ID | 标题 | 源文件 | SHA-256 | 页数 | 点击组 | 动画段 |
| --- | --- | --- | --- | --- | --- | --- |
| `personal-to-region-report` | 从个人到区域：生态足迹计算器汇报 | `李逸翔汇报_修改版(1)(1).pptx` | `007b1f014a90a8972ff5f1c51880695fdf81dc75a697b73ff8c8260b2f16dfb7` | 3 | 7 | 52 |
| `ecological-footprint-cases` | 生态足迹分析：长汀案例 | `final(2).pptx` | `31f4c0a4c78735b5763dee64732a3fc89a8b62b923d3541a42f494ab3a3076ef` | 4 | 13 | 170 |

两份 Downloads 原件未修改，仓库中的副本逐字节一致。所有 222 段均为 450 ms 入场淡入，页面切换为 500 ms 淡入。

## CI 渲染链

1. Python 标准库解析 Open XML 的动画目标、点击组、with 关系和延迟，生成每个可见性检查点的临时 PPTX。源 PPTX 不变。
2. LibreOffice Impress headless 将检查点导出为 PDF；Poppler `pdftocairo` 以 1920×1080 栅格化。
3. 官方 `cwebp` 以 VP8L 无损编码，按图像 SHA-256 去重。当前共 41 张帧和 2 张缩略图，含 manifest/catalog 的资源约 2.79 MB。
4. FFmpeg 将每个点击组的 222 段动画按原延迟/时长合成为 20 个正向 VP9 WebM，再逐帧倒序生成 20 个反向 WebM；正反向均为 1920×1080、30fps、无音轨。
5. 生成传统 `catalog.js` 与 `manifest.js`，前端不使用 fetch，所有静态帧和视频路径相对且必须实际存在。原始 PPTX 提交到仓库，静态帧与视频只在 GitHub CI 的 `build/courseware` 生成，不提交为本机产物。

默认和 CI 后端是 LibreOffice。PowerPoint COM 只能由 `--renderer powerpoint` 显式选择，用于本机保真对照，不是发布依赖。

## 视频验收

- 共 20 个 forward 和 20 个 reverse，VP9 Profile 0、BT.709、yuv420p、30fps、短 GOP 6、无音轨；40 个 WebM 合计 37,796,379 字节（约 36.05 MiB）。
- 正反各 355 帧，reverse 的解码 framemd5 与 forward 完全倒序；首末帧与 `startFrame/endFrame` 闭合，最大 RGB MAE 为 1.345/255，来自 YUV420 色度抽样往返。
- 14 个单延迟批次组使用精确差异 sprite + fade + overlay，6 个多延迟批次组使用逐像素独立 alpha 合成，未把整组简化成一次淡入或用矩形裁剪掩盖重叠。
- manifest 保留精确 `durationMs`。30fps 的帧数和 WebM 毫秒时间戳会产生至多一帧的量化差异，前端按实际 `video.duration` 做反向位置映射并至少容忍一帧。
- 静态帧、缩略图、manifest/catalog 与全部视频合计 40,596,696 字节（约 38.72 MiB），低于 256 MB 构建上限。

## 双后端对照

PowerPoint 参考资源与 LibreOffice 结果逐帧比较过：可见对象集合、层级和位置一致，三个嵌入 Excel 图表及两张界面截图完整。差异主要是字体栅格化、字距、抗锯齿和少量文本自动换行；未发现缺字、豆腐块、图表缺失、遮挡或裁切。

CI 会按课件声明自动下载并注册精确的 `Noto Sans CJK SC`，当前字体状态为 `available`，不再用 `Noto Sans SC` 替代。`Noto Sans SC` 仍单独保留为其他缺字情况的后备；两份字体的下载 URL、SHA-256 和 OFL 许可均固定并写入 `build/courseware/build-report.json`。

## 更新边界

首版只接受当前课件需要的整对象 entrance fade、click/with 和 fade 页面切换。遇到运动、旋转、缩放、退场/强调、音视频、非 fade 切换或无法保真转换的段落/图表内部构建，转换器按课件、页码和节点报错并阻止发布。

新增或修改课件后，必须重新运行转换、真实课件浏览器检查和视觉抽查，并递增 `desktop-revision.txt`，不能只替换 PPTX 后沿用旧帧。

两套课件在目录和放映页均可独立切换；切换时停止当前视频并进入目标课件第一页。播放中回退却从当前时间点倒放，组完成后回退却倒放上一组，不能只用静态回退代替。
