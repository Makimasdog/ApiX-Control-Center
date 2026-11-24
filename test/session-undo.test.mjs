import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {codingFixture, finish, action} from './coding-harness.mjs';

/**
 * 会话级撤销
 *
 * 目标：文件工具改错了，用户能一键回到本轮之前，而不是只能靠 git 或手工还原。
 * 边界（不可放宽）：
 *   - 只覆盖本会话文件工具的改动，不含命令改动和会话开始前已有的改动
 *   - 改动后又被别人改过的文件只提示，不覆盖
 *   - 本会话新建的文件，撤销就是删除
 */

const session = (h) => ({id: h.id, project_id: 'p'});

test('撤销把改过的文件还原、把新建的文件删掉', async () => {
  await codingFixture(async (h) => {
    const edited = join(h.root, 'src/app.txt');
    writeFileSync(edited, 'original\n');
    h.queue(
      action('edit_file', {path: 'src/app.txt', expectedSha256: createHash('sha256').update('original\n').digest('hex'), edits: [{oldText: 'original', newText: 'changed'}]}),
      action('write_file', {path: 'src/created.txt', content: 'new file\n'}),
      finish,
    );
    await h.service.message(h.id, {content: '改一个文件再建一个'});
    await h.idle();
    assert.equal(readFileSync(edited, 'utf8'), 'changed\n');
    assert.ok(existsSync(join(h.root, 'src/created.txt')));

    const preview = await h.coding.preview(session(h));
    assert.equal(preview.files.length, 2);
    assert(preview.files.every((file) => file.status === 'clean'));
    assert.equal(preview.undoable, true);
    assert.equal(preview.restorable, 2);

    const result = await h.coding.undo(session(h), {confirm: true});
    assert.deepEqual(result.skipped, []);
    assert.equal(result.restored.length, 2);
    assert.equal(readFileSync(edited, 'utf8'), 'original\n');
    assert.equal(existsSync(join(h.root, 'src/created.txt')), false);

    // 撤销后再预览：状态已回到本轮之前，不再有可还原目标。
    const after = await h.coding.preview(session(h));
    assert.equal(after.restorable, 0);
    assert.equal(after.undoable, false);
  }, {idleMs: 20000});
});

test('改动后又被外部修改的文件只报告冲突，不覆盖用户内容', async () => {
  await codingFixture(async (h) => {
    const target = join(h.root, 'src/conflict.txt');
    writeFileSync(target, 'before\n');
    h.queue(action('write_file', {path: 'src/conflict.txt', content: 'agent wrote this\n'}), finish);
    await h.service.message(h.id, {content: '写文件'});
    await h.idle();
    writeFileSync(target, '用户随后自己改的\n');

    const preview = await h.coding.preview(session(h));
    assert.equal(preview.files.length, 1);
    assert.equal(preview.files[0].status, 'conflict');
    assert.equal(preview.undoable, false);

    const result = await h.coding.undo(session(h), {confirm: true});
    assert.deepEqual(result.restored, []);
    assert.match(result.skipped[0].reason, /又被修改/);
    assert.equal(readFileSync(target, 'utf8'), '用户随后自己改的\n');
  }, {idleMs: 20000});
});

test('没有明确确认就不执行撤销', async () => {
  await codingFixture(async (h) => {
    const target = join(h.root, 'src/keep.txt');
    writeFileSync(target, 'keep\n');
    h.queue(action('write_file', {path: 'src/keep.txt', content: 'replaced\n'}), finish);
    await h.service.message(h.id, {content: '覆盖'});
    await h.idle();

    await assert.rejects(h.coding.undo(session(h), {}), /确认/);
    assert.equal(readFileSync(target, 'utf8'), 'replaced\n');
  }, {idleMs: 20000});
});
