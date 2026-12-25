/* 只监听本机的静态服务；readBody(pathname) 返回响应正文，返回 null 表示 404。 */
'use strict';
const http = require('node:http');
const path = require('node:path');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png' };

async function serve(readBody) {
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const body = readBody(pathname);
    response.writeHead(body === null ? 404 : 200, { 'Content-Type': (MIME[path.extname(pathname)] || 'application/octet-stream') + '; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(body === null ? '' : body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

module.exports = { serve };
