import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fetch} from './local-fetch.mjs';
import {git} from '../src/projects/git.mjs';
import {staticFilePath} from '../src/infrastructure/static-files.mjs';
import {
  classifyReaderFile,
  maxReaderBytesForKind,
  packageReaderContent,
  readWorkspaceReaderFile,
} from '../src/projects/file-reader.mjs';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {buildMultiPagePdf, buildTestPng, MALICIOUS_SVG} from './reader-fixtures.mjs';

test('阅读器扩展名分类与内容魔数/编码校验', () => {
  assert.equal(classifyReaderFile('a/b.PDF')?.kind, 'pdf');
  assert.equal(classifyReaderFile('photo.Jpeg')?.kind, 'image');
  assert.equal(classifyReaderFile('icon.svg')?.kind, 'svg');
  assert.equal(classifyReaderFile('README.markdown')?.kind, 'markdown');
  assert.equal(classifyReaderFile('archive.zip'), null);

  const pdf = buildMultiPagePdf();
  assert.equal(packageReaderContent('sample.pdf', pdf).mime, 'application/pdf');
  assert.throws(() => packageReaderContent('fake.pdf', Buffer.from('not a pdf')), /不是有效的 PDF/);

  const png = buildTestPng();
  assert.equal(packageReaderContent('pic.png', png).kind, 'image');
  assert.throws(() => packageReaderContent('fake.png', Buffer.from('plain text')), /格式与扩展名不符/);

  assert.equal(packageReaderContent('icon.svg', Buffer.from(MALICIOUS_SVG)).kind, 'svg');
  assert.throws(() => packageReaderContent('bad.svg', Buffer.from('not svg at all')), /不是有效的 SVG/);
  assert.throws(() => packageReaderContent('bad.md', Buffer.from([0x00, 0x01])), /二进制内容/);

  assert.throws(() => packageReaderContent('.env', Buffer.from('SECRET=1')), err => err.statusCode === 403 && err.code === 'SENSITIVE_FILE');
  assert.throws(() => packageReaderContent('x.zip', Buffer.from([1, 2, 3])), err => err.statusCode === 415 && err.code === 'UNSUPPORTED_FORMAT');
  assert.throws(() => packageReaderContent('big.md', Buffer.alloc(maxReaderBytesForKind('markdown') + 1, 0x61)), err => err.statusCode === 413 && err.code === 'FILE_TOO_LARGE');
});

test('工作区阅读器路径隔离：拒绝目录穿越、.git、敏感文件与越界符号链接', () => {
  const root = mkdtempSync(join(tmpdir(), 'apix-reader-ws-'));
  const outside = mkdtempSync(join(tmpdir(), 'apix-reader-out-'));
  try {
    writeFileSync(join(root, 'a.pdf'), buildMultiPagePdf());
    writeFileSync(join(root, '.env'), 'TOKEN=secret-value', 'utf8');
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config.pdf'), buildMultiPagePdf());
    writeFileSync(join(outside, 'secret.pdf'), buildMultiPagePdf());
    symlinkSync(join(outside, 'secret.pdf'), join(root, 'escape.pdf'));

    assert.equal(readWorkspaceReaderFile(root, 'a.pdf').source, 'worktree');
    assert.throws(() => readWorkspaceReaderFile(root, '../outside/secret.pdf'), /项目目录之外/);
    assert.throws(() => readWorkspaceReaderFile(root, '.env'), /敏感文件受保护/);
    assert.throws(() => readWorkspaceReaderFile(root, '.git/config.pdf'), /不允许访问 \.git/);
    assert.throws(() => readWorkspaceReaderFile(root, 'escape.pdf'), /项目目录之外/);
    assert.throws(() => readWorkspaceReaderFile(root, 'missing.pdf'), err => err.statusCode === 404);
  } finally {
    rmSync(root, {recursive: true, force: true});
    rmSync(outside, {recursive: true, force: true});
  }
});

test('本地 pdf.js 与 marked 静态资源白名单精确映射且拒绝穿越与扩展名伪装', () => {
  const root = resolve('.');
  assert.equal(staticFilePath(root, 'vendor/pdfjs/build/pdf.mjs'), join(root, 'node_modules/pdfjs-dist/build/pdf.mjs'));
  assert.equal(staticFilePath(root, 'vendor/pdfjs/build/pdf.worker.min.mjs'), join(root, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'));
  assert.equal(staticFilePath(root, 'vendor/pdfjs/cmaps/UniGB-UCS2-H.bcmap'), join(root, 'node_modules/pdfjs-dist/cmaps/UniGB-UCS2-H.bcmap'));
  assert.equal(staticFilePath(root, 'vendor/marked/marked.esm.js'), join(root, 'node_modules/marked/lib/marked.esm.js'));
  assert.equal(staticFilePath(root, 'file-reader.css'), join(root, 'web/styles/file-reader.css'));

  for (const bad of [
    'vendor/pdfjs/build/../package.json',
    'vendor/pdfjs/build/pdf.mjs.map',
    'vendor/pdfjs/cmaps/evil.js',
    'vendor/pdfjs/standard_fonts/x.exe',
    'vendor/marked/other.js',
    'vendor/pdfjs\\build\\pdf.mjs',
  ]) {
    assert.equal(staticFilePath(root, bad), null, bad);
  }
});

test('HTTP 集成：严格所有者、Git 暂存区读索引而非工作区、范围切换与错误提示', async t => {
  const h = await startDeliveryFixture({ startupMs: 30000, serverEnv: { APIX_OWNER_TOKEN_REQUIRED: '0' } });
  t.after(() => h.close());

  const pdfName = 'docs/sample.pdf';
  mkdirSync(join(h.project, 'docs'), {recursive: true});
  writeFileSync(join(h.project, pdfName), buildMultiPagePdf([{label: 'WorktreePdfVersion'}]));
  writeFileSync(join(h.project, 'doc.md'), '# 工作区标题\n', 'utf8');
  writeFileSync(join(h.project, 'pic.png'), buildTestPng(120, 80));
  writeFileSync(join(h.project, 'evil.svg'), MALICIOUS_SVG, 'utf8');
  writeFileSync(join(h.project, 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
  writeFileSync(join(h.project, '.env'), 'API_KEY=top-secret', 'utf8');

  await git(h.project, ['init', '-b', 'main']);
  await git(h.project, ['config', 'user.name', 'test']);
  await git(h.project, ['config', 'user.email', 'test@example.org']);
  await git(h.project, ['add', '--', 'doc.md']);
  await git(h.project, ['commit', '-m', 'init md']);

  const base = `/api/projects/${h.projectId}`;

  // 未携带 owner token / cookie 的直接请求必须 401
  const noAuth = await globalThis.fetch(`${h.origin}${base}/files/reader-content?path=${encodeURIComponent('pic.png')}`);
  assert.equal(noAuth.status, 401);
  const noAuthGit = await globalThis.fetch(`${h.origin}${base}/git/file-content?path=doc.md&scope=staged`);
  assert.equal(noAuthGit.status, 401);

  // 文件树读取工作区 PDF / PNG / SVG
  const pdfRes = await fetch(`${h.origin}${base}/files/reader-content?path=${encodeURIComponent(pdfName)}`);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.equal(pdfRes.headers.get('x-apix-source'), 'worktree');
  assert.match(pdfRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(Buffer.compare(Buffer.from(await pdfRes.arrayBuffer()), readWorkspaceReaderFile(h.project, pdfName).bytes), 0);

  const pngRes = await fetch(`${h.origin}${base}/files/reader-content?path=pic.png`);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  const svgRes = await fetch(`${h.origin}${base}/files/reader-content?path=evil.svg`);
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');

  // 敏感文件与非支持二进制返回结构化错误码
  const envRes = await fetch(`${h.origin}${base}/files/reader-content?path=.env`);
  assert.equal(envRes.status, 403);
  assert.equal((await envRes.json()).code, 'SENSITIVE_FILE');
  const zipRes = await fetch(`${h.origin}${base}/files/reader-content?path=archive.zip`);
  assert.equal(zipRes.status, 415);
  assert.equal((await zipRes.json()).code, 'UNSUPPORTED_FORMAT');

  // 先暂存 v1，再修改工作区为 v2 —— staged 预览必须是索引里的 v1，绝不能误读工作区 v2
  writeFileSync(join(h.project, pdfName), buildMultiPagePdf([{label: 'StagedPdfV1Marker'}]));
  writeFileSync(join(h.project, 'doc.md'), '# 暂存版本V1\n', 'utf8');
  await git(h.project, ['add', '--', pdfName, 'doc.md']);
  writeFileSync(join(h.project, pdfName), buildMultiPagePdf([{label: 'WorktreePdfV2Marker'}]));
  writeFileSync(join(h.project, 'doc.md'), '# 工作区新改动V2\n', 'utf8');

  const stagedMd = await fetch(`${h.origin}${base}/git/file-content?path=doc.md&scope=staged`);
  assert.equal(stagedMd.status, 200);
  assert.equal(stagedMd.headers.get('x-apix-source'), 'index');
  assert.match(await stagedMd.text(), /暂存版本V1/);

  const workMd = await fetch(`${h.origin}${base}/git/file-content?path=doc.md&scope=unstaged`);
  assert.equal(workMd.headers.get('x-apix-source'), 'worktree');
  assert.match(await workMd.text(), /工作区新改动V2/);

  const stagedPdf = await fetch(`${h.origin}${base}/git/file-content?path=${encodeURIComponent(pdfName)}&scope=staged`);
  const stagedPdfBytes = Buffer.from(await stagedPdf.arrayBuffer());
  assert(stagedPdfBytes.includes(Buffer.from('StagedPdfV1Marker')));
  assert(!stagedPdfBytes.includes(Buffer.from('WorktreePdfV2Marker')));

  const unstagedPdf = await fetch(`${h.origin}${base}/git/file-content?path=${encodeURIComponent(pdfName)}&scope=unstaged`);
  const unstagedPdfBytes = Buffer.from(await unstagedPdf.arrayBuffer());
  assert(unstagedPdfBytes.includes(Buffer.from('WorktreePdfV2Marker')));

  // 从索引移除的文件：staged 预览明确报不存在，不能回退读取工作区残留内容
  await git(h.project, ['rm', '--cached', '-f', '-q', '--', 'doc.md']);
  const deletedStaged = await fetch(`${h.origin}${base}/git/file-content?path=doc.md&scope=staged`);
  assert.equal(deletedStaged.status, 404);
  assert.equal((await deletedStaged.json()).code, 'INDEX_BLOB_NOT_FOUND');

  // 跨项目隔离：不存在的 projectId 返回错误，不读其他项目文件
  const badProject = await fetch(`${h.origin}/api/projects/nonexistent-project/files/reader-content?path=pic.png`);
  assert.equal(badProject.status, 400);
});
