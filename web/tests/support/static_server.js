/* 只监听本机的静态服务；readBody(pathname) 返回响应正文，返回 null 表示 404。
   与桌面端 MyGo 一样支持单段 Range，视频定位依赖它。 */
'use strict';
const http = require('node:http');
const path = require('node:path');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.webm': 'video/webm' };
const TEXT_TYPES = /^text\//;

async function serve(readBody) {
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const body = readBody(pathname);
    if (body === null) { response.writeHead(404); response.end(); return; }
    const type = MIME[path.extname(pathname)] || 'application/octet-stream';
    const headers = { 'Content-Type': TEXT_TYPES.test(type) ? type + '; charset=utf-8' : type, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    const content = Buffer.from(body);
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
    if (!range || Number(range[1]) >= content.length) { response.writeHead(200, headers); response.end(content); return; }
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : Infinity, content.length - 1);
    response.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${content.length}` });
    response.end(content.subarray(start, end + 1));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

module.exports = { serve };
