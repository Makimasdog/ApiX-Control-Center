import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collect} from '../dist/web/agent-center.js';
import {applyFeedbackSnapshot, createEmptyFeedbackState} from '../dist/web/task-feedback-model.js';

const task = (id,status,extra={}) => ({id,status,project_id:'p',prompt:id,runtime:'fixture',...extra});
const snapshot = tasks => ({projects:[{id:'p',name:'项目'}],tasks,employees:[],approvals:[],runs:[],messages:[]});

test('单任务按最新运行计一次，排除接续来源、自动等待和派生计划摘要',()=>{
  const data=snapshot([task('old','failed'),task('new','running',{resumes_task_id:'old'}),task('auto','blocked',{automatic_wait:true}),task('review','completed',{plan_id:'plan'}),task('error','failed'),task('done','accepted'),task('other','unknown',{project_id:'other'})]);
  data.runs=[{id:'r2',task_id:'new',pending_interactions:2},{id:'r1',task_id:'new',pending_interactions:3}];
  const inboxes=new Map([['p',{decisions:[{aggregatePlan:'plan'},{title:'独立澄清',target:{goal:'g'}}],messages:[],unread:4}]]);
  const view=collect(data,inboxes,{});
  assert.deepEqual(view.lists[1].map(row=>row.title),['new','review','error','独立澄清']);
  assert.match(view.lists[1][0].summary,/2 项待交互/);
  assert.deepEqual([view.pending,view.running,view.unread],[4,1,4]);
  data.runs[0].pending_interactions=0;
  assert.equal(collect(data,inboxes,{}).pending,3);
});

test('主助手操作审批与任务启动审批分别计数，处理后独立消退',()=>{
  const data=snapshot([]);
  const inbox={decisions:[{target:{assistant:{id:'s',approval:true}}}],messages:[],unread:1};
  const counts=()=>{
    const {pending,approvalsDue,unread}=collect(data,new Map([['p',inbox]]),{});
    return [pending,approvalsDue,unread];
  };
  assert.deepEqual(counts(),[1,1,1]);
  data.tasks.push(task('a','awaiting_approval'));
  data.approvals.push({id:'request',task_id:'a',status:'pending'});
  assert.deepEqual(counts(),[2,2,1]);
  inbox.decisions=[{target:{assistant:{id:'s',approval:false}}}];
  assert.deepEqual(counts(),[2,1,1]);
  inbox.decisions=[];
  assert.deepEqual(counts(),[1,1,1]);
  data.tasks[0].status='running';
  data.approvals[0].status='approved';
  assert.deepEqual(counts(),[0,0,1]);
});

test('审批完成后消除待办与提醒，未读独立保留',()=>{
  const data=snapshot([task('a','awaiting_approval')]);
  data.approvals=[{id:'request',task_id:'a',status:'pending'}];
  const inboxes=new Map([['p',{decisions:[],messages:[],unread:2}]]);
  const counts=()=>{const {pending,approvalsDue,unread}=collect(data,inboxes,{});return [pending,approvalsDue,unread];};
  assert.deepEqual(counts(),[1,1,2]);
  const initial=applyFeedbackSnapshot(createEmptyFeedbackState(),data,true);
  assert.equal(initial.added.length,1);
  data.tasks[0].status='running';
  data.approvals[0].status='approved';
  assert.deepEqual(counts(),[0,0,2]);
  const after=applyFeedbackSnapshot(initial.next,data,true);
  assert.ok(after.next.items[0].resolved && after.next.items[0].read);
  for(const [status,count] of [['completed',1],['needs_revision',1],['unknown',1],['accepted',0],['rejected',0],['cancelled',0]]){
    data.tasks[0].status=status;
    assert.deepEqual(counts(),[count,0,2]);
  }
});
