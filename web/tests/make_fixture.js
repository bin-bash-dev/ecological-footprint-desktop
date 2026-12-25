/* 生成 tests/fixture：两套示例课件，画面由本机 Edge 渲染为 1920×1080 WebP；第一套另用 ffmpeg 合成正反向视频。
   用法：node web/tests/make_fixture.js（ffmpeg 取自 build/tools，也可用 FFMPEG_PATH 指定） */
'use strict';
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./support/edge.js');

const fixtureDir = path.join(__dirname, 'fixture');
const ffmpeg = process.env.FFMPEG_PATH || path.join(__dirname, '../../build/tools/ffmpeg/ffmpeg-9.1-full_build/bin/ffmpeg.exe');
const FPS = 30;
const LANDS = [['耕地', '#c59b3c'], ['草地', '#9cbf5a'], ['林地', '#2f7d4f'], ['渔业用地', '#4f8fc9'], ['建设用地', '#8a6d4f'], ['碳吸收地', '#6b7a8f']];

const cover = (title, color) => `<main style="background:${color};color:#fff;justify-content:center"><h1 style="font-size:150px">${title}</h1></main>`;
const lands = (count, conclusion) => `<main><h1>六类生物生产性土地</h1><section>${LANDS.map(([name, color], index) => `<div style="background:${color};visibility:${index < count ? 'visible' : 'hidden'}">${name}</div>`).join('')}</section><h2 style="visibility:${conclusion ? 'visible' : 'hidden'}">统一折算为全球公顷，才能相加</h2></main>`;
const statement = (title, answer, shown) => `<main style="justify-content:center"><h1>${title}</h1><h2 style="visibility:${shown ? 'visible' : 'hidden'}">${answer}</h2></main>`;

const fade = (delayMs, durationMs) => ({ effect: 'fade', delayMs, durationMs });
const appear = (delayMs) => ({ effect: 'appear', delayMs, durationMs: 0 });
const DECKS = [
  { id: 'fixture-footprint', title: '示例课件：什么是生态足迹', hasClips: true, fonts: [{ name: '微软雅黑', status: 'available' }], slides: [
    { initial: cover('什么是生态足迹', '#1b7a50'), groups: [] },
    { initial: lands(0, false), groups: [
      [[lands(2, false), fade(0, 500)], [lands(4, false), fade(600, 500)], [lands(6, false), fade(1200, 500)]],
      [[lands(6, true), fade(0, 400)]]
    ] },
    { initial: statement('足迹大于承载力，意味着什么？', '出现生态赤字', false), groups: [[[statement('足迹大于承载力，意味着什么？', '出现生态赤字', true), appear(0)]]] }
  ] },
  { id: 'fixture-capacity', title: '示例课件：生态承载力', fonts: [{ name: '方正大黑', status: 'substituted', replacement: '微软雅黑' }], slides: [
    { initial: cover('生态承载力', '#2c67ad'), groups: [] },
    { initial: statement('哪些因素影响承载力？', '面积、产量因子、均衡因子', false), groups: [[[statement('哪些因素影响承载力？', '面积、产量因子、均衡因子', true), fade(0, 400)]]] }
  ] }
];

const page = (body) => `<!DOCTYPE html><meta charset="utf-8"><style>*{box-sizing:border-box;margin:0}body{font-family:"Microsoft YaHei",sans-serif;color:#13221b}main{display:flex;flex-direction:column;gap:70px;width:1920px;height:1080px;padding:100px 120px;background:#fff}h1{font-size:88px}h2{font-size:68px;color:#1b7a50}section{display:grid;grid-template-columns:repeat(3,1fr);gap:36px}section div{padding:75px 0;text-align:center;font-size:60px;font-weight:700;color:#fff;border-radius:20px}</style>${body}`;
const pad = (number) => String(number).padStart(3, '0');
const script = (assignment) => 'window.EFDesktop = window.EFDesktop || {};\n' + assignment + '\n';
const write = (name, text) => { const file = path.join(fixtureDir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

/** 按各段的淡入时间把静态画面合成一段视频；倒放是同一画面序列的逐帧倒序。 */
function encodeClip(base, startFrame, segments, durationMs, file, isReverse) {
  const seconds = Math.max(1, Math.round(durationMs * FPS / 1000)) / FPS;
  const inputs = [startFrame, ...segments.map((segment) => segment.frame)]
    .flatMap((frame) => ['-loop', '1', '-framerate', String(FPS), '-t', String(seconds), '-i', path.join(fixtureDir, base + frame)]);
  const filters = segments.flatMap(({ delayMs, durationMs: fadeMs }, index) => {
    const fadeIn = fadeMs ? `,fade=t=in:st=${delayMs / 1000}:d=${fadeMs / 1000}:alpha=1` : '';
    return [`[${index + 1}:v]format=yuva444p${fadeIn}[top${index}]`, `[${index ? 'mix' + (index - 1) : '0:v'}][top${index}]overlay=format=yuv444[mix${index}]`];
  });
  filters.push(`[mix${segments.length - 1}]${isReverse ? 'reverse,' : ''}format=yuv420p[out]`);
  const target = path.join(fixtureDir, base + file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  execFileSync(ffmpeg, ['-y', '-v', 'error', ...inputs, '-filter_complex', filters.join(';'), '-map', '[out]', '-an', '-r', String(FPS), '-c:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0', '-g', '15', '-fflags', '+bitexact', '-flags:v', '+bitexact', target]);
}

function addClip(base, group, startFrame, number, groupNumber) {
  const name = `clips/slide-${pad(number)}-group-${pad(groupNumber)}`;
  const durationMs = Math.max(...group.segments.map((segment) => segment.delayMs + segment.durationMs));
  group.clip = { forward: name + '-forward.webm', reverse: name + '-reverse.webm', durationMs, startFrame, endFrame: group.segments[group.segments.length - 1].frame };
  encodeClip(base, startFrame, group.segments, durationMs, group.clip.forward, false);
  encodeClip(base, startFrame, group.segments, durationMs, group.clip.reverse, true);
}

async function main() {
  const browser = await launch();
  try {
    const tab = await browser.openPage();
    const render = async (html, file, width = 1920) => {
      await tab.setViewport(1920, 1080);
      await tab.goto('data:text/html;base64,' + Buffer.from(page(html)).toString('base64'));
      if (width !== 1920) { await tab.evaluate(`document.body.style.zoom = ${width / 1920}`); await tab.setViewport(width, Math.round(width * 9 / 16)); }
      await tab.screenshot(path.join(fixtureDir, file), 'webp', 80);
    };
    const decks = [];
    for (const deck of DECKS) {
      const base = 'courseware/' + deck.id + '/';
      const source = { name: deck.id + '.pptx', sha256: crypto.createHash('sha256').update(deck.id).digest('hex') };
      const slides = [];
      for (const [slideIndex, slide] of deck.slides.entries()) {
        const number = slideIndex + 1;
        let frameIndex = 0;
        const nextFrame = async (html) => { const frame = `frames/slide-${pad(number)}-${pad(frameIndex++)}.webp`; await render(html, base + frame); return frame; };
        const entry = { id: 'slide-' + number, number, initialFrame: await nextFrame(slide.initial), transition: { effect: 'fade', durationMs: 500 }, groups: [] };
        let checkpoint = entry.initialFrame;
        for (const [groupIndex, segments] of slide.groups.entries()) {
          const group = { id: `slide-${number}-group-${groupIndex + 1}`, trigger: 'click', segments: [] };
          for (const [html, timing] of segments) group.segments.push({ frame: await nextFrame(html), ...timing });
          if (deck.hasClips) addClip(base, group, checkpoint, number, groupIndex + 1);
          checkpoint = group.segments[group.segments.length - 1].frame;
          entry.groups.push(group);
        }
        slides.push(entry);
      }
      await render(deck.slides[0].initial, base + 'thumbnail.webp', 640);
      const manifest = { schema: 1, id: deck.id, title: deck.title, source, width: 1920, height: 1080, slides };
      write(base + 'manifest.js', script('window.EFDesktop.manifests = window.EFDesktop.manifests || {};\nwindow.EFDesktop.manifests[' + JSON.stringify(deck.id) + '] = ' + JSON.stringify(manifest, null, 2) + ';'));
      decks.push({ id: deck.id, title: deck.title, source, manifest: base + 'manifest.js', thumbnail: base + 'thumbnail.webp', slideCount: slides.length, clickGroupCount: slides.reduce((sum, slide) => sum + slide.groups.length, 0), fonts: deck.fonts });
    }
    write('courseware/catalog.js', script('window.EFDesktop.catalog = ' + JSON.stringify({ schema: 1, decks }, null, 2) + ';'));
    write('desktop-version.js', script("window.EFDesktop.build = { version: '1.0.0-r1', revision: 1, upstreamVersion: '1.0.0', upstreamSha: '" + '0'.repeat(40) + "' };"));
  } finally { await browser.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
