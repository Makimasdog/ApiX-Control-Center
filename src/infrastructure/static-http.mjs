import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { staticFilePath } from './static-files.mjs';
import { ownerLoginHtml } from './owner-access.mjs';

const monacoWorkerCache = new Map();

async function getMonacoWorkerManifest(root) {
  const cached = monacoWorkerCache.get(root);
  if (cached) return cached;
  const assetsDir = join(root, 'node_modules/monaco-editor/min/vs/assets');
  const names = await readdir(assetsDir);
  const pick = prefix => {
    const match = names.find(name => name.startsWith(prefix) && name.endsWith('.js'));
    return match ? `/vendor/monaco/vs/assets/${match}` : '';
  };
  const manifest = {
    editor: pick('editor.worker-'),
    ts: pick('ts.worker-'),
    json: pick('json.worker-'),
    css: pick('css.worker-'),
    html: pick('html.worker-'),
  };
  monacoWorkerCache.set(root, manifest);
  return manifest;
}

const contentTypes = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".ico": "image/x-icon",
  ".webp": "image/webp", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".wasm": "application/wasm",
};

export async function serveStatic(request, response, pathname, root, ownerAccess) {
  if(pathname==='/'||pathname==='/index.html'){
    if(!ownerAccess.authorized(request)){response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});response.end(ownerLoginHtml);return;}
    response.setHeader('Set-Cookie',ownerAccess.cookie());
  }
  const relativePath = pathname === "/" ? "index.html" : pathname.slice(1);
  if (relativePath === 'vendor/monaco/workers.json' && ['GET', 'HEAD'].includes(request.method ?? '')) {
    try {
      const manifest = await getMonacoWorkerManifest(root);
      const body = JSON.stringify(manifest);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(404);
      response.end('Not found');
    }
    return;
  }
  // staticFilePath 维护允许公开访问的“白名单”,是安全边界 —— 防止源码、数据库文件或 .env 密钥被下载。
  const publicPath = staticFilePath(root, relativePath);
  if (!publicPath) { response.writeHead(404); response.end('Not found'); return; }
  const filePath = normalize(publicPath);
  // normalize 折叠 a/../b 片段后确认仍在 root 内,阻止目录穿越;同时只允许 GET/HEAD。
  if (!filePath.startsWith(`${root}${sep}`) || !["GET", "HEAD"].includes(request.method ?? "")) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  try {
    if (!(await stat(filePath)).isFile()) throw new Error("Not a file");
    const body = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": contentTypes[extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
}
