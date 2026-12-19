import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {stripVTControlCharacters} from 'node:util';
import {openEditor} from '../src/tui/editor.mjs';
import {fileCompletion} from '../src/tui/file-completion.mjs';
import {cells} from '../src/tui/layout.mjs';
import {HELP} from '../src/tui/commands.mjs';

const commands = HELP.map(([syntax, description]) => ({name: syntax.split(' ')[0], description}));
function setup(t, options = {}){
  const input = new PassThrough(), out = new PassThrough();
  out.rows = 14;
  out.columns = 24;
  const editor = openEditor({input, out, paint: (_, s) => s, commands, ...options});
  t.after(editor.close);
  editor.draw();
  return {input, out, ...editor};
}

test('busy 草稿保留、分段箭头、独立 Esc 和 Ctrl+C、关闭回收', async t => {
  let stops = 0;
  const changes = [];
  const e = setup(t, {busy: true, initialText: '中👩‍💻', onInterrupt: () => stops++, onChange: s => changes.push(s)});
  e.input.write('\x1b');
  await wait(10);
  e.input.write('[D好\x03');
  assert.equal(stops, 1);
  assert.deepEqual(changes, ['中好👩‍💻']);
  e.input.write('\x1b');
  await wait(160);
  assert.equal(stops, 2);
  e.input.write('\x0c');
  await Promise.resolve();
  e.close();
  e.close();
  assert.equal(await e.result, null);
  assert.equal(e.getText(), '中好👩‍💻');
  for (const name of ['data', 'keypress', 'end']) assert.equal(e.input.listenerCount(name), 0);
  assert.equal(e.out.listenerCount('resize'), 0);
  assert.doesNotMatch(e.out.read().toString(), /\x1b\[\d*[JH]/);
});

test('历史搜索可撤销、继续向前查找后编辑，命令菜单优先退出', async t => {
  const history = ['第一条', '其他', '第二条'];
  let stops = 0;
  const e = setup(t, {history, initialText: '/s', onInterrupt: () => stops++});
  e.input.write('\x12条\x03');
  assert.equal(e.getText(), '/s');
  e.input.write('\x1b');
  await wait(160);
  assert.equal(stops, 0);
  e.input.write('\x03');
  assert.equal(stops, 1);
  e.input.write('\x12条\x12\r补充\r');
  assert.equal(await e.result, '第一条补充');
  assert.equal(history.at(-1), '第一条补充');
});

test('粘贴换行、历史恢复与按逻辑行和字素编辑', async t => {
  const e = setup(t, {busy: true, history: ['旧内容']});
  e.input.write('草稿\x1b[A\x1b[B\x1b[200~\r\n中文 👩‍💻\x1b[201~\x17');
  assert.equal(e.getText(), '草稿\n中文 ');
  e.input.write('\x01\x1b[C\x0b长句'.concat('测试'.repeat(20), '\x15新行\r'));
  assert.equal(await e.result, '草稿\n新行');
});

test('busy 窄屏含 footer、长草稿和菜单始终在预算内，/s 保留排序', async t => {
  const e = setup(t, {busy: true, footer: () => 'Esc 停止 Enter 排队', initialText: '/s'});
  for (const rows of [8, 11, 14, 23, 30]){
    e.out.rows = rows;
    e.out.read();
    e.out.emit('resize');
    const frame = e.out.read().toString();
    assert.doesNotMatch(frame, /\x1b\[[;\d]*m/);
    const lines = stripVTControlCharacters(frame).split('\r\n');
    assert.ok(lines.length <= Math.max(5, Math.floor(rows / 2)));
    assert.ok(lines.every(line => cells(line) < e.out.columns));
    assert.match(lines.at(-1), /Enter 排队/);
    assert.match(lines.join(''), /❯ \/s/);
  }
  e.input.write('\x1b[B\r');
  assert.equal(await e.result, '/status');
  const draft = '长文\n'.repeat(30) + '末行';
  const long = setup(t, {busy: true, initialText: draft, history: Array(20).fill('匹配'), footer: () => '运行中'});
  long.out.read();
  long.input.write('\x12');
  await Promise.resolve();
  const lines = stripVTControlCharacters(long.out.read().toString()).split('\r\n');
  assert.ok(lines.length <= 7);
  assert.match(lines.join(''), /末行.*匹配.*运行中/);
  long.input.write('\x03\r');
  assert.equal(await long.result, draft);
});

test('真实项目按当前目录模糊补全，Enter 只提交文本', async t => {
  const e = setup(t, {projectPath: process.cwd(), busy: true});
  e.input.write('看 @src/tui/edtr\t谢谢\r');
  assert.equal(await e.result, '看 @src/tui/editor.mjs 谢谢');
});

test('路径空格、拒绝链接与越界、目录读取次数和候选上限', async t => {
  const root = fs.realpathSync.native(process.cwd());
  const opened = [];
  let reads = 0;
  t.mock.method(fs, 'lstatSync', path => ({isDirectory: () => path === join(root, '文 档')}));
  t.mock.method(fs.realpathSync, 'native', path => path);
  t.mock.method(fs, 'opendirSync', path => {
    opened.push(path);
    let i = 0;
    return {closeSync(){}, readSync(){
      reads++;
      const name = path === root ? ['文 档', '链接'][i] ?? `file${i}` : '报告 1.txt';
      i++;
      return {name, isDirectory: () => name === '文 档', isSymbolicLink: () => name === '链接', isFile: () => true};
    }};
  });
  const find = fileCompletion(root);
  for (const s of ['@../', '@/etc/', '@C:/', '@链接/', 'mail@x']) assert.deepEqual(find(s, s.length), []);
  assert.deepEqual(opened, []);
  assert.equal(find('@', 1).length, 12);
  assert.equal(find('@链接', 3).length, 0);
  assert.equal(reads, 512);
  const e = setup(t, {projectPath: root});
  e.input.write('看 @文\t报\t\r');
  assert.equal(await e.result, '看 @"文 档/报告 1.txt" ');
  assert.deepEqual(opened, [root, root, join(root, '文 档')]);
});
