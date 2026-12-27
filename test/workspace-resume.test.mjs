import test from 'node:test';
import assert from 'node:assert/strict';
import {createSceneStore} from '../dist/web/workspace-continuity.js';
import {createResumeItems} from '../dist/web/workspace-resume.js';

function storage() {
  const map=new Map();
  return {getItem:key=>map.get(key),setItem:(key,value)=>map.set(key,value)};
}

test('重开保留混合标签顺序和当前差异，终端只记数量，过滤非法路径',()=>{
  const disk=storage();
  createSceneStore(disk).saveLayout('A',[
    {kind:'file',id:'x.ts',content:'private'}, {kind:'chat',id:'s'},
    {kind:'terminal',id:'private',title:'private'}, {kind:'file',id:'../outside'},
    {kind:'diff',id:'bad:x.ts'}, {kind:'diff',id:'staged:x.ts'}, {kind:'diff',id:'unstaged:x.ts'},
  ],'diff:staged:x.ts');
  assert.doesNotMatch(disk.getItem('apix.workspace.layout.v1:A'),/private/);
  const store=createSceneStore(disk);
  const layout=store.layout('A');
  assert.deepEqual([...layout.tabs.keys()],['file:x.ts','chat:s','diff:staged:x.ts','diff:unstaged:x.ts']);
  assert.equal(layout.selected.id,'staged:x.ts');
  assert.equal(layout.terminals,1);
  assert.equal(store.layout('B'),undefined);
  disk.setItem('apix.workspace.layout.v1:A','{');
  assert.equal(store.layout('A'),undefined);
});

test('编辑位置按项目与路径隔离，损坏值与不可用存储降级',()=>{
  const disk=storage();
  createSceneStore(disk).saveCursor('A','x',19,4,108);
  const store=createSceneStore(disk);
  assert.deepEqual(store.cursor('A','x'),{line:19,column:4,top:108});
  assert.equal(store.cursor('B','x'),undefined);
  assert.equal(store.cursor('A','y'),undefined);
  store.saveCursor('A','x',-1,2,0);
  assert.equal(store.cursor('A','x'),undefined);
  createSceneStore(null).saveLayout('A',[],'');
});

test('只显示本项目未完成及离开后新结果，首访排除历史结果，摘要不落盘',()=>{
  const disk=storage();
  const tasks=[{project_id:'A',id:'a',status:'completed',result:'输出摘要'}, {project_id:'A',id:'b',status:'running'}, {project_id:'B',id:'c',status:'running'}];
  const resumeItems=createResumeItems();
  assert.deepEqual(resumeItems(tasks,'A',true).map(t=>t.id),['b']);
  createSceneStore(disk).taskBaseline('A',[['a','running']]);
  const previous=createSceneStore(disk).taskBaseline('A',[['a','completed'],['b','running']]);
  assert.deepEqual(resumeItems(tasks,'A',true,previous).map(t=>t.result),['输出摘要','']);
  assert.doesNotMatch(disk.getItem('apix.workspace.tasks.v1:A'),/输出摘要/);
  assert.deepEqual(resumeItems(tasks,'A',true,new Map([['a','completed']])).map(t=>t.id),['b']);
});

test('前台完成不进入离开结果，已捕获的摘要可更新，重试后不重复捕获',()=>{
  const resume=createResumeItems();
  const away={project_id:'A',id:'away',status:'completed',result:'初稿'};
  const live={project_id:'A',id:'live',status:'running'};
  const before=new Map([['away','running'],['live','running']]);
  assert.deepEqual(resume([away,live],'A',true,before).map(t=>t.id),['away','live']);
  live.status='completed';
  away.result='终稿';
  assert.deepEqual(resume([away,live],'A',false,before).map(t=>t.result),['终稿']);
  away.status='running';
  assert.equal(resume([away,live],'A',false)[0].done,false);
  away.status='completed';
  assert.deepEqual(resume([away,live],'A',false),[]);
});

test('迟到终态仅按最新匹配运行的结束时间补记，边界与缺失信息保守排除',()=>{
  const iso=ms=>new Date(ms).toISOString();
  const task={project_id:'A',id:'t',status:'completed',updated_at:iso(1500)};
  const interval={hiddenAt:1000,returnedAt:2000};
  const run={task_id:'t',status:'completed',ended_at:iso(1500)};
  const count=runs=>createResumeItems()([task],'A',false,new Map([['t','running']]),interval,runs).length;
  assert.equal(count([run]),1);
  assert.equal(count([]),0);
  assert.equal(count([{...run,status:'failed'},run]),0);
  for(const ended_at of [undefined,null,'invalid',iso(900),iso(1000),iso(2000),iso(2100)]) {
    assert.equal(count([{...run,ended_at},run]),0);
  }
});
