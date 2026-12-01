import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseAcpArgs, formatAcpArgs} from '../dist/web/employee-settings.js';

// A1 界面缺口：参数输入框标注「JSON 字符串数组」，实现曾按空白拆分，含空格路径会被拆碎。
test('ACP args parse as a JSON string array and keep a Windows path with spaces as one argument', () => {
  const input = '["C:\\\\Program Files\\\\agent\\\\run.mjs","--stdio"]';
  assert.deepEqual(parseAcpArgs(input), {args: ['C:\\Program Files\\agent\\run.mjs', '--stdio']});
  // 回显必须仍是合法 JSON，可原样再解析。
  const echoed = formatAcpArgs(['C:\\Program Files\\agent\\run.mjs', '--stdio']);
  assert.deepEqual(parseAcpArgs(echoed), {args: ['C:\\Program Files\\agent\\run.mjs', '--stdio']});
});

test('ACP args treat blank input as no arguments and reject malformed JSON without guessing', () => {
  assert.deepEqual(parseAcpArgs(''), {args: []});
  assert.deepEqual(parseAcpArgs('   '), {args: []});
  assert.deepEqual(parseAcpArgs('[]'), {args: []});
  assert('error' in parseAcpArgs('--stdio'));
  assert('error' in parseAcpArgs('{"a":1}'));
  assert('error' in parseAcpArgs('[1,"x"]'));
  assert('error' in parseAcpArgs('[null]'));
});

test('ACP args echo is empty for no arguments so the field does not show a stray value', () => {
  assert.equal(formatAcpArgs([]), '');
  assert.equal(formatAcpArgs(undefined), '');
  assert.equal(formatAcpArgs(['--stdio']), '["--stdio"]');
});
