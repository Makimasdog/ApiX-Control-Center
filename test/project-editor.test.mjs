import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createProjectEntry,
  getProjectFileGitHistory,
  getProjectFileGitMarkers,
  isSensitiveProjectPath,
  moveProjectEntry,
  readProjectFileForEditor,
  renameProjectEntry,
  replaceInProjectFiles,
  saveProjectFile,
  searchProjectFiles,
} from '../src/projects/project-editor.mjs';
import { staticFilePath } from '../src/infrastructure/static-files.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('sensitive file detection blocks secrets while allowing .env.example', () => {
  assert.equal(isSensitiveProjectPath('.env'), true);
  assert.equal(isSensitiveProjectPath('config/.env.production'), true);
  assert.equal(isSensitiveProjectPath('keys/server.pem'), true);
  assert.equal(isSensitiveProjectPath('keys/id_ed25519'), true);
  assert.equal(isSensitiveProjectPath('credentials.json'), true);
  assert.equal(isSensitiveProjectPath('model-credentials.json'), true);
  assert.equal(isSensitiveProjectPath('.git/config'), true);
  assert.equal(isSensitiveProjectPath('.env.example'), false);
  assert.equal(isSensitiveProjectPath('.env.template'), false);
  assert.equal(isSensitiveProjectPath('src/index.ts'), false);
});

test('readProjectFileForEditor & saveProjectFile enforce version conflict, sensitive, binary and symlink protection', () => {
  const root = makeTempDir('apix-editor-rw-');
  const outside = makeTempDir('apix-editor-outside-');
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(root, '.env'), 'API_KEY=super-secret\n', 'utf8');
    writeFileSync(join(root, '.env.example'), 'API_KEY=placeholder\n', 'utf8');
    writeFileSync(join(root, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret\n', 'utf8');

    const envFile = readProjectFileForEditor(root, '.env');
    assert.equal(envFile.sensitive, true);
    assert.equal(envFile.readOnly, true);
    assert.equal(envFile.content, '');
    assert.throws(() => saveProjectFile(root, { path: '.env', content: 'HACK=1', force: true }), /敏感文件/);

    const exampleEnv = readProjectFileForEditor(root, '.env.example');
    assert.equal(exampleEnv.sensitive, false);
    assert.equal(exampleEnv.readOnly, false);
    assert.match(exampleEnv.content, /placeholder/);

    const binFile = readProjectFileForEditor(root, 'bin.dat');
    assert.equal(binFile.binary, true);
    assert.equal(binFile.readOnly, true);
    assert.throws(() => saveProjectFile(root, { path: 'bin.dat', content: 'text', force: true }), /二进制/);

    const app = readProjectFileForEditor(root, 'src/app.ts');
    assert.equal(app.readOnly, false);
    assert.match(app.version, /^[a-f0-9]{64}$/);

    // Valid optimistic save
    const saved = saveProjectFile(root, {
      path: 'src/app.ts',
      content: 'export const v = 2;\n',
      expectedVersion: app.version,
    });
    assert.equal(saved.saved, true);
    assert.notEqual(saved.version, app.version);

    // External modification triggers 409 VERSION_CONFLICT
    writeFileSync(join(root, 'src', 'app.ts'), 'export const v = 99;\n', 'utf8');
    assert.throws(
      () => saveProjectFile(root, { path: 'src/app.ts', content: 'export const v = 3;\n', expectedVersion: saved.version }),
      err => {
        assert.equal(err.statusCode, 409);
        assert.equal(err.code, 'VERSION_CONFLICT');
        assert.match(err.details.currentContent, /99/);
        return true;
      },
    );

    // Explicit force save succeeds
    const forced = saveProjectFile(root, { path: 'src/app.ts', content: 'export const v = 3;\n', force: true });
    assert.equal(forced.saved, true);
    assert.equal(readFileSync(join(root, 'src', 'app.ts'), 'utf8'), 'export const v = 3;\n');

    // Out-of-bounds traversal and symlink protection
    assert.throws(() => readProjectFileForEditor(root, '../outside/secret.txt'), /项目目录之外/);
    let symlinkCreated = false;
    try {
      symlinkSync(join(outside, 'secret.txt'), join(root, 'escape-link.txt'), 'file');
      symlinkCreated = true;
    } catch {
      /* Windows without symlink privilege */
    }
    if (symlinkCreated) {
      assert.throws(() => readProjectFileForEditor(root, 'escape-link.txt'), /项目目录之外/);
      assert.throws(() => saveProjectFile(root, { path: 'escape-link.txt', content: 'x', force: true }), /项目目录之外/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('create, rename, and move enforce collisions, nesting, and protected paths', () => {
  const root = makeTempDir('apix-editor-tree-');
  try {
    const dir = createProjectEntry(root, { kind: 'dir', path: 'src' });
    assert.equal(dir.created, true);
    const file = createProjectEntry(root, { kind: 'file', path: 'src/a.ts', content: 'const a = 1;\n' });
    assert.equal(file.created, true);
    assert.throws(() => createProjectEntry(root, { kind: 'file', path: 'src/a.ts' }), /已存在/);
    assert.throws(() => createProjectEntry(root, { kind: 'file', path: '.env' }), /敏感文件/);
    assert.throws(() => createProjectEntry(root, { kind: 'file', path: '.git/hooks/x' }), /\.git/);
    assert.throws(() => createProjectEntry(root, { kind: 'file', path: '../escape.ts' }), /项目目录之外/);

    const renamed = renameProjectEntry(root, { path: 'src/a.ts', newName: 'b.ts' });
    assert.equal(renamed.path, 'src/b.ts');
    assert.throws(() => renameProjectEntry(root, { path: 'src/b.ts', newName: '.env' }), /敏感文件/);

    createProjectEntry(root, { kind: 'dir', path: 'lib' });
    const moved = moveProjectEntry(root, { fromPath: 'src/b.ts', toDir: 'lib' });
    assert.equal(moved.moved, true);
    assert.equal(moved.path, 'lib/b.ts');
    assert.equal(readFileSync(join(root, 'lib', 'b.ts'), 'utf8'), 'const a = 1;\n');

    createProjectEntry(root, { kind: 'dir', path: 'lib/nested' });
    assert.throws(() => moveProjectEntry(root, { fromPath: 'lib', toDir: 'lib/nested' }), /自身或其子目录/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('searchProjectFiles skips sensitive files and replaceInProjectFiles checks expectedVersion', () => {
  const root = makeTempDir('apix-editor-search-');
  try {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'src', 'one.ts'), 'const token = "hello";\nexport { token };\n', 'utf8');
    writeFileSync(join(root, 'src', 'two.ts'), 'console.log("hello world");\n', 'utf8');
    writeFileSync(join(root, '.env'), 'GREETING=hello\n', 'utf8');
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'hello\n', 'utf8');

    const res = searchProjectFiles(root, { query: 'hello', caseSensitive: true });
    assert.equal(res.totalMatches, 2);
    assert.equal(res.files.length, 2);
    assert.ok(res.skippedSensitive >= 1);
    assert.ok(res.files.every(f => f.path !== '.env' && !f.path.startsWith('node_modules/')));

    // Modify two.ts after search preview to verify optimistic conflict skip
    writeFileSync(join(root, 'src', 'two.ts'), 'console.log("changed externally");\n', 'utf8');
    const replaced = replaceInProjectFiles(root, {
      query: 'hello',
      replacement: 'hi',
      caseSensitive: true,
      files: res.files.map(f => ({ path: f.path, expectedVersion: f.version })),
    });
    assert.equal(replaced.replacedFiles.length, 1);
    assert.equal(replaced.replacedFiles[0].path, 'src/one.ts');
    assert.equal(replaced.conflicts.length, 1);
    assert.equal(replaced.conflicts[0].path, 'src/two.ts');
    assert.equal(readFileSync(join(root, 'src', 'one.ts'), 'utf8'), 'const token = "hi";\nexport { token };\n');
    assert.equal(readFileSync(join(root, 'src', 'two.ts'), 'utf8'), 'console.log("changed externally");\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileGitMarkers returns added, modified, deleted, and untracked markers in temp git repo', async () => {
  const root = makeTempDir('apix-editor-git-');
  try {
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.local'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
    writeFileSync(join(root, 'demo.txt'), 'line1\nline2\nline3\nline4\n', 'utf8');
    execFileSync('git', ['add', 'demo.txt'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });

    const clean = await getProjectFileGitMarkers(root, 'demo.txt');
    assert.equal(clean.inGitRepo, true);
    assert.equal(clean.fileStatus, 'clean');
    assert.equal(clean.added.length, 0);

    // Modify line2, remove line3, append line5
    writeFileSync(join(root, 'demo.txt'), 'line1\nline2-mod\nline4\nline5\n', 'utf8');
    const mod = await getProjectFileGitMarkers(root, 'demo.txt');
    assert.equal(mod.fileStatus, 'modified');
    assert.ok(mod.modified.length >= 1 || mod.added.length >= 1);

    // Untracked file marks all lines as added
    writeFileSync(join(root, 'new.txt'), 'a\nb\n', 'utf8');
    const untracked = await getProjectFileGitMarkers(root, 'new.txt');
    assert.equal(untracked.fileStatus, 'untracked');
    assert.deepEqual(untracked.added, [{ startLine: 1, endLine: 3 }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getProjectFileGitHistory reads bounded selection history, supports non-Git empty state, and protects secrets', async () => {
  const gitRoot = makeTempDir('apix-editor-history-');
  const plainRoot = makeTempDir('apix-editor-nogit-');
  try {
    // Non-Git empty state
    writeFileSync(join(plainRoot, 'notes.txt'), 'hello\nworld\n', 'utf8');
    const nonGit = await getProjectFileGitHistory(plainRoot, { path: 'notes.txt', startLine: 1, endLine: 2 });
    assert.equal(nonGit.inGitRepo, false);
    assert.equal(nonGit.commits.length, 0);
    assert.match(nonGit.emptyReason, /不是 Git 仓库/);

    // Git repo with multiple commits
    execFileSync('git', ['init'], { cwd: gitRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.local'], { cwd: gitRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRoot, stdio: 'ignore' });
    writeFileSync(join(gitRoot, 'calc.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n', 'utf8');
    writeFileSync(join(gitRoot, '.env'), 'SECRET=1\n', 'utf8');
    execFileSync('git', ['add', 'calc.ts'], { cwd: gitRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: add initial calc'], { cwd: gitRoot, stdio: 'ignore' });

    writeFileSync(join(gitRoot, 'calc.ts'), 'export function add(a: number, b: number) {\n  return Math.trunc(a + b);\n}\n', 'utf8');
    execFileSync('git', ['add', 'calc.ts'], { cwd: gitRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'fix: truncate result'], { cwd: gitRoot, stdio: 'ignore' });

    const history = await getProjectFileGitHistory(gitRoot, { path: 'calc.ts', startLine: 2, endLine: 2, limit: 1 });
    assert.equal(history.inGitRepo, true);
    assert.equal(history.scope, 'selection');
    assert.equal(history.commits.length, 1);
    assert.equal(history.truncated, true);
    assert.match(history.commits[0].subject, /truncate result/);
    assert.ok(history.commits[0].patch.includes('Math.trunc'));

    const sensitive = await getProjectFileGitHistory(gitRoot, { path: '.env', startLine: 1, endLine: 1 });
    assert.equal(sensitive.inGitRepo, false);
    assert.equal(sensitive.sensitive, true);
    assert.equal(sensitive.commits.length, 0);

    await assert.rejects(() => getProjectFileGitHistory(gitRoot, { path: '../outside.ts' }), /项目目录之外/);
  } finally {
    rmSync(gitRoot, { recursive: true, force: true });
    rmSync(plainRoot, { recursive: true, force: true });
  }
});

test('staticFilePath allows local Monaco vendor assets and blocks traversal/unsafe extensions', () => {
  const root = '/tmp/fake-apix';
  assert.ok(staticFilePath(root, 'vendor/monaco/vs/loader.js'));
  assert.ok(staticFilePath(root, 'vendor/monaco/vs/editor/editor.main.js'));
  assert.ok(staticFilePath(root, 'vendor/monaco/vs/editor/editor.main.css'));
  assert.ok(staticFilePath(root, 'monaco-worker.js'));
  assert.ok(staticFilePath(root, 'project-editor.css'));
  assert.equal(staticFilePath(root, 'vendor/monaco/vs/../../package.json'), null);
  assert.equal(staticFilePath(root, 'vendor/monaco/vs/.env'), null);
  assert.equal(staticFilePath(root, 'vendor/monaco/vs/shell.sh'), null);
});
