import test from 'node:test';
import assert from 'node:assert/strict';
import {createProjectSelection} from '../dist/web/project-selection.js';

function fixture(paths = ['a.ts', 'b.ts']) {
  const state = {project: 'a', available: true, paths, prompts: [], commits: [], errors: [], saves: 0};
  const files = {
    dirtyPaths: () => state.paths,
    async saveDirty() { state.saves++; return false; },
    setProject(id, discard) { state.commits.push({id, discard}); return true; },
  };
  const select = createProjectSelection({
    files, current: () => state.project, available: () => state.available,
    refresh: async () => true,
    choose: async paths => { state.prompts.push(paths); return state.choice ?? 'cancel'; },
    apply: id => { state.project = id; }, toast: message => state.errors.push(message),
  });
  return {state, files, select};
}

test('cancel terminates the request and concurrent selections never replay it', async () => {
  const {state, select} = fixture();
  assert.deepEqual(await Promise.all([select('b'), select('c')]), [false, false]);
  for (let i = 0; i < 3; i++) assert.equal(await select('a'), true);
  assert.deepEqual(state.prompts, [['a.ts', 'b.ts']]);
  assert.deepEqual(state.commits, []);
  assert.equal(state.saves, 0);
  assert.equal(state.project, 'a');
  state.choice = 'discard';
  assert.equal(await select('b'), true);
  assert.deepEqual(state.commits, [{id: 'b', discard: true}]);
});

test('adding a project preserves dirty files silently and clean projects switch without Git checks', async () => {
  const {state, select} = fixture();
  assert.equal(await select('b', true), false);
  assert.equal(state.project, 'a');
  state.paths = [];
  assert.equal(await select('b'), true);
  assert.deepEqual(state.commits, [{id: 'b', discard: false}]);
  assert.deepEqual(state.prompts, []);
});

test('failed save stays put and successful retry commits only once after saving', async () => {
  const {state, files, select} = fixture();
  state.choice = 'save';
  assert.equal(await select('b'), false);
  assert.equal(state.errors.length, 1);
  assert.equal(state.project, 'a');
  assert.deepEqual(state.commits, []);
  files.saveDirty = async () => {
    assert.equal(await select('c'), false);
    assert.equal(state.project, 'a');
    return true;
  };
  assert.equal(await select('b'), true);
  assert.deepEqual(state.commits, [{id: 'b', discard: false}]);
  assert.equal(state.prompts.length, 2);
});

test('target disappearing during save prevents the switch', async () => {
  const {state, files, select} = fixture();
  state.choice = 'save';
  files.saveDirty = async () => { state.available = false; return true; };
  assert.equal(await select('b'), false);
  assert.deepEqual(state.commits, []);
  assert.equal(state.project, 'a');
});
