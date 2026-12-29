import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeTeamRuns,teamStage} from '../dist/web/team-progress-summary.js';
import {buildPaletteActions,filterPaletteItems} from '../dist/web/command-palette.js';

const runs = ['draft','planning','awaiting_confirmation','running','reviewing','repairing','recovering',
  'awaiting_decision','paused','awaiting_delivery','stopped','new_phase'].map((status,i) => ({
  id:String(i),projectId:i%2?'B':'A',status,updatedAt:`2026-12-${10+i}T00:00:00Z`,
  members:[{roleId:'reviewer',executorId:'alice'}],steps:[{roleId:'reviewer',executorId:'alice'}],
}));

test('阶段互斥，未知值保留标签，角色和执行者在每个未停止任务只计一次',()=>{
  const result = summarizeTeamRuns(runs);
  assert.deepEqual(result.counts,{active:5,confirmation:1,decision:1,delivery:1,stopped:1,draft:1,paused:1,other:1});
  assert.equal(teamStage('new_phase'),'new_phase');
  assert.equal(result.roles.get('reviewer'),11);
  assert.equal(result.executors.get('alice'),11);
  assert.deepEqual([...result.projects],[['A',6],['B',6]]);
  assert.equal(result.latest,'2026-12-21T00:00:00Z');
});

test('项目筛选同时隔离时间、成员和待办，仲裁优先于确认和交付',()=>{
  const a = summarizeTeamRuns(runs,'A');
  assert.equal(a.latest,'2026-12-20T00:00:00Z');
  assert.equal(a.executors.get('alice'),5);
  assert.equal(a.projects.has('B'),false);
  assert.equal(a.next,'1 个任务待确认分工');
  assert.match(summarizeTeamRuns(runs).next,/待仲裁/);
  assert.match(summarizeTeamRuns(runs.filter(r=>r.status==='awaiting_delivery')).next,/尚未合并/);
});

test('空列表和无匹配项目不产生任务或待办',()=>{
  const empty = summarizeTeamRuns([]);
  assert.deepEqual(summarizeTeamRuns(runs,'C'),empty);
  assert.equal(empty.next,'');
  assert.equal(empty.latest,'');
  assert(Object.values(empty.counts).every(n=>n===0));
});

test('口语化输入命中纯导航动作',()=>{
  for (const [id,queries] of Object.entries({open:['自主开发','团队干活'],create:['自动分工','帮我做完这个功能','新建自主团队任务'],
    progress:['多人审查','交叉检查','互相审查','换人接着做','主动接力','异常自动恢复','查看团队交叉审查/接力进度']})) {
    for (const query of queries) {
      const [item] = filterPaletteItems(buildPaletteActions(),{query,scope:'all'});
      assert.equal(item.id,`team:${id}`,query);
      assert.deepEqual(item.action,{kind:'team',tab:id==='create'?'create':'runs'});
    }
  }
});
