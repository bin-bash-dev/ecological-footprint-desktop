# 生态足迹课堂桌面端

独立的 Windows 课堂应用：在一个 exe 中提供离线课件动画放映和完整的[生态足迹计算器](https://github.com/bin-bash-dev/ecological-footprint)。原仓库仅以只读 Git submodule 作为上游，本仓库不会向原仓库写入桌面代码。

## 最终用户

- 支持 Windows 10/11 64 位，需要可用的 Microsoft Edge WebView2 Runtime；Windows 11 通常已自带。
- 下载 Release 中单个 `ecological-footprint-classroom-*-windows-amd64.exe`，核对同名 `.sha256` 后直接运行。无需 Office、Node、Python、Go 或课件目录。
- 若启动时提示缺少 WebView2，请按提示安装或修复微软官方运行时后重开；应用不会自动联网安装。
- 当前版本未进行代码签名，Windows 可能显示 SmartScreen 提示。Windows 10 是支持目标，但未实机验证时不宣称已经实测。

## 功能

- 两套内嵌课件共 7 页，按 20 个点击组生成正反向视频，完整保留 222 段入场淡入的延迟和页面切换。
- 点击播放当前组，播放中回退从当前时间点倒放，组完成后回退却倒放上一组；两套课件可独立选择，也能在放映页直接切换。
- 空格/右键/点击下一步，左键/Backspace 回退，Home/End 首尾页，`F` 全屏，`Esc` 退出，`A` 自动播放。
- 课件资源加载失败会明确停止，不静默跳过动画；支持重试、回退和跳页。
- 上游计算器以主文档运行，保留课堂、个人、区域、经济、研究、导出和打印能力；点击“返回课件”回到目录。
- 无 CDN、无运行时网络请求、无应用内自动更新。

## 开发环境

需要 Git、Python 3.12+、Node.js 20+ 和 Go 1.27.3。MyGo 固定为 `v1.0.0-beta.16`，不需要 Bun、npm 包或前端打包器。FFmpeg 用于在 GitHub 编译时生成正反向 WebM，不是运行时依赖。

```bash
git submodule update --init --recursive
python scripts/install_courseware_tools.py
```

课件工具下载地址和 SHA-256 固定在 `scripts/install_courseware_tools.py`。便携工具放在 `build/tools/`；Noto Sans CJK SC 和后备 Noto Sans SC 均按 OFL 许可自动下载到当前用户字体目录并注册到 HKCU，无需管理员权限，不修改系统级字体或代理配置。LibreOffice、Poppler、libwebp 和构建字体都不会作为运行时依赖交付。

在 Windows Bash 中构建：

```bash
export PATH="$PATH:$PWD/build/tools/libreoffice/program:$PWD/build/tools/poppler/poppler-26.09.0/Library/bin:$PWD/build/tools/libwebp/libwebp-1.6.0-windows-x64/bin:$PWD/build/tools/ffmpeg/ffmpeg-9.1-full_build/bin"
python scripts/prepare_frontend.py --renderer libreoffice
go tool mygo build -platform windows/amd64 -skip-installer -max-size 256 -version 1.0.0-r1
```

准备脚本只修改 `build/frontend/`，不会改写 `upstream/`。它按明确文件清单清理旧产物，禁止递归删除。`--renderer powerpoint` 仅用于有 PowerPoint 的本机保真对照；CI 和默认发布使用 LibreOffice。

## 测试

```bash
(cd upstream/ecological-footprint/calculator && node --test)
PYTHONPATH=scripts python -m unittest discover -s scripts/tests -p 'test_*.py'
node --test web/tests/*.test.js
go test ./desktop/...
node web/tests/browser_check.js
```

浏览器检查覆盖 `http://` 与 `file://`，视觉证据在 `web/tests/artifacts/`。最终发布还必须在真实 MyGo/WebView2 窗口复验课件、计算器导出/打印和独立 exe 启动。

## 更新课件

1. 将新 PPTX 原样加入 `courseware/sources/`，在 `courseware/catalog.json` 登记稳定 ASCII ID、中文标题和相对路径。
2. 运行 LibreOffice 转换和浏览器检查，检查中文、图表、所有中间动画及字体替代报告。
3. 同一上游版本下更新桌面或课件时，递增 `desktop-revision.txt`；不要覆盖旧 Release。
4. 提交后手动触发 `Upstream release`，或在下一次定时检查中构建。

首版严格支持当前课件所需的整对象 entrance fade、click/with 和 fade 页面切换。运动、旋转、缩放、退场/强调、音视频、复杂图表内部动画或其他未支持语义会按课件、页码和节点明确报错并阻止发布，不会静默丢失。

## 上游版本驱动发布

`Upstream release` 每 15 分钟在轻量 Ubuntu job 中检查原仓库 `main` 的固定提交，只有新版本或新桌面修订才启动 Windows 构建。也支持手动触发。GitHub 可能在仓库长期无活动时停用定时工作流，因此保留手动入口。

- `calculator/src/version.js` 与 `package.json` 必须一致且为 `x.y.z`，上游降级会失败。
- tag 为 `v<上游版本>-r<桌面修订号>`；上游版本变化时修订号自动重置为 1。
- 所有测试、转换和构建通过后才提交 submodule 更新、打 tag 和发布；已有 tag 不移动，已有资产不覆盖。
- 若 tag 已存在而 Release 中断，工作流从原 tag 恢复，只补缺失资产。

架构与前后端合同见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)；课件哈希、渲染链和保真记录见 [docs/COURSEWARE.md](docs/COURSEWARE.md)。

## 许可

桌面代码采用 MIT。上游计算器保留 MIT 与文档 CC BY-SA 4.0 声明；MyGo 采用 MIT。课件由项目使用者提供并随本仓库公开发布。第三方构建工具不嵌入 exe，其各自许可不因本项目的许可而改变。
