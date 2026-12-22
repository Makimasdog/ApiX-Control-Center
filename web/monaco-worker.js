'use strict';

// Same-origin Monaco worker shim so Electron CSP never needs blob: or unsafe-eval.
const ALLOWED_WORKER_URL = /^\/vendor\/monaco\/vs\/assets\/[a-zA-Z0-9_.-]+\.worker-[a-zA-Z0-9_-]+\.js$/;
const targetUrl = new URLSearchParams(self.location.search).get('url') || '';
if (!ALLOWED_WORKER_URL.test(targetUrl)) {
  throw new Error('Invalid Monaco worker URL');
}
importScripts(targetUrl);
self.postMessage({ type: 'vscode-worker-ready' });
