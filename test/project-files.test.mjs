import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {listProjectFiles, readProjectFilePreview} from '../src/projects/project-files.mjs';

test('listProjectFiles sorts directories first, respects showHidden, and rejects traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'apix-project-files-'));
  try {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'docs'));
    mkdirSync(join(root, '.hidden-dir'));
    writeFileSync(join(root, 'README.md'), '# hello\nline 2\n', 'utf8');
    writeFileSync(join(root, 'package.json'), '{"name":"demo"}', 'utf8');
    writeFileSync(join(root, '.env'), 'SECRET=1', 'utf8');
    writeFileSync(join(root, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');

    const rootList = listProjectFiles(root, '');
    assert.deepEqual(
      rootList.entries.map(e => `${e.kind}:${e.name}`),
      ['dir:docs', 'dir:src', 'file:package.json', 'file:README.md'],
    );

    const hiddenList = listProjectFiles(root, '', {showHidden: true});
    assert(hiddenList.entries.some(e => e.name === '.hidden-dir'));
    assert(hiddenList.entries.some(e => e.name === '.env'));

    const subList = listProjectFiles(root, 'src');
    assert.deepEqual(subList.entries.map(e => e.path), ['src/index.ts']);

    assert.throws(() => listProjectFiles(root, '../outside'), /项目目录之外/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('readProjectFilePreview returns text lines, flags binary files, and rejects traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'apix-project-preview-'));
  try {
    writeFileSync(join(root, 'notes.md'), '第一行\n第二行\n', 'utf8');
    writeFileSync(join(root, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    const text = readProjectFilePreview(root, 'notes.md');
    assert.equal(text.binary, false);
    assert.equal(text.truncated, false);
    assert.equal(text.lines, 3);
    assert(text.content.includes('第一行'));

    const binary = readProjectFilePreview(root, 'bin.dat');
    assert.equal(binary.binary, true);
    assert.equal(binary.content, '');

    assert.throws(() => readProjectFilePreview(root, '../notes.md'), /项目目录之外/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
