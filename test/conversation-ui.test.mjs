import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { ConversationParser, readConversation } from '../dist/web/conversation-stream.js';
import { saveBrief } from '../dist/web/requirements-form.js';
import { ABOUT_STORAGE_NOTE, aboutDialogMarkup, aboutVersionLabel } from '../dist/web/about-dialog.js';

import {projectExecutionMode} from '../dist/web/session-tools.js';

test('blank conversation uses the selected project ApiX policy and server default',()=>{
  const policies=[{project_id:'a',subject:'role-1',mode:'full_access'},
    {project_id:'b',subject:'apix',mode:'read_only'},{project_id:'a',subject:'apix',mode:'ask_approval'}];
  assert.equal(projectExecutionMode(policies,'a'),'ask_approval');
  assert.equal(projectExecutionMode(policies,'b'),'read_only');
  assert.equal(projectExecutionMode(policies,'c'),'full_access');
});

const encoder=new TextEncoder();
const frame=(type,data)=>`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const complete={id:'s1',revision:3,turns:[{role:'user',content:'问题'},{role:'apix',content:'正式回复'}]};
function response(chunks) {return new Response(new ReadableStream({start(controller){for(const chunk of chunks)controller.enqueue(encoder.encode(chunk));controller.close();}}));}
test('actual parser retains bytes and frames across every UTF-8 boundary',()=>{
  const parser=new ConversationParser();const bytes=encoder.encode(frame('delta',{text:'中文😀"\n'}));const events=[];
  for(const byte of bytes)events.push(...parser.push(Uint8Array.of(byte)));
  events.push(...parser.push(new Uint8Array(),true));
  assert.deepEqual(events,[{type:'delta',data:{text:'中文😀"\n'}}]);
});
test('actual parser accepts CRLF, comments, no optional space and multiline JSON',()=>{
  const parser=new ConversationParser();
  const raw=': comment\r\nevent:delta\r\ndata:{\r\ndata: "text": "中文"\r\ndata:}\r\n\r\n';
  const events=[];for(const byte of encoder.encode(raw))events.push(...parser.push(Uint8Array.of(byte)));
  assert.deepEqual(events,[{type:'delta',data:{text:'中文'}}]);
});
test('complete uses apix formal session and ignores duplicate/invalid later events',async()=>{
  const seen=[];
  await readConversation(response([frame('start',{sessionId:'s1'}),frame('delta',{text:'预览'}),frame('complete',complete)+'event: delta\ndata: invalid\n\n']), 's1', {delta:text=>seen.push(text),complete:s=>seen.push(s)});
  assert.deepEqual(seen,['预览',complete]);
});
test('error and EOF retain received deltas and preserve the original error',async()=>{
  for(const end of [frame('error',{error:'服务失败'}),'']){
    let partial='';let finalized=false;
    await assert.rejects(readConversation(response([frame('delta',{text:'已有片段'}),end]),'s1',{delta:t=>partial+=t,complete:()=>finalized=true}),end?/服务失败/:/连接中断/);
    assert.equal(partial,'已有片段');assert.equal(finalized,false);
  }
});
test('wrong target and invalid formal role are rejected',async()=>{
  const callbacks={delta(){assert.fail('unexpected delta');},complete(){assert.fail('unexpected complete');}};
  await assert.rejects(readConversation(response([frame('start',{sessionId:'other'})]),'s1',callbacks),/目标不匹配/);
  await assert.rejects(readConversation(response([frame('complete',{...complete,turns:[{role:'assistant',content:'wrong'}]})]),'s1',callbacks),/正式对话/);
});
test('complete without deltas and consecutive requests each finalize once',async()=>{
  const seen=[];const callbacks={delta(){},complete:s=>seen.push(s.revision)};
  await readConversation(response([frame('complete',complete)]),'s1',callbacks);
  await readConversation(response([frame('complete',{...complete,revision:4})]),'s1',callbacks);
  assert.deepEqual(seen,[3,4]);
});
test('HTTP errors do not become secondary parser errors',async()=>{
  await assert.rejects(readConversation(new Response('{"error":"拒绝"}',{status:400}),'s1',{delta(){},complete(){}}),/拒绝/);
});

test('tool activity reaches its callback without entering streamed reply text',async()=>{
  const tools=[];let text='';
  await readConversation(response([frame('tool',{toolName:'read',phase:'start'}),frame('tool',{toolName:'read',phase:'end',isError:false}),frame('delta',{text:'已检查'}),frame('complete',complete)]),'s1',{tool:e=>tools.push(e),delta:t=>text+=t,complete(){}});
  assert.deepEqual(tools,[{toolName:'read',phase:'start',isError:false},{toolName:'read',phase:'end',isError:false}]);assert.equal(text,'已检查');
  await assert.rejects(readConversation(response([frame('tool',{toolName:'read',phase:'invalid'})]),'s1',{delta(){},complete(){}}),/工具活动/);
});

test('brief saves retain the original target and chained revision across navigation',async()=>{
  const original={id:'old-target',revision:3,requirements:{goal:'old',scope:'old'}};
  const entries=[['goal','new goal'],['scope','new scope']];const calls=[];
  let visible=original;
  const result=await saveBrief(original,entries,async(id,revision,field,value)=>{
    calls.push({id,revision,field,value});
    visible={id:'new-target',revision:99,requirements:{goal:'unrelated'}};
    entries[1][1]='changed after navigation';
    return {...original,revision:revision+1};
  });
  assert.deepEqual(calls,[{id:'old-target',revision:3,field:'goal',value:'new goal'},{id:'old-target',revision:4,field:'scope',value:'new scope'}]);
  assert.equal(result.revision,5);assert.equal(visible.id,'new-target');
});
test('unchanged brief makes no requests and failures stop later writes',async()=>{
  const s={id:'s1',revision:1,requirements:{goal:'same'}};
  assert.equal(await saveBrief(s,[['goal','same']],()=>assert.fail('unexpected write')),s);
  let calls=0;await assert.rejects(saveBrief(s,[['goal','changed'],['scope','new']],async()=>{calls++;throw new Error('stale');}),/stale/);
  assert.equal(calls,1);
});

test('about dialog shows product name, version, local storage note and update/close entries',()=>{
  const markup=aboutDialogMarkup('0.6.0-beta.8','source');
  assert.ok(markup.includes('ApiX Control Center'));
  assert.ok(markup.includes('当前版本：v0.6.0-beta.8 · 源码运行'));
  assert.ok(markup.includes(ABOUT_STORAGE_NOTE));
  assert.ok(markup.includes('SQLite'),'本地存储说明需点明 SQLite');
  assert.ok(markup.includes('data-about-updates>版本与更新'),'需提供版本与更新入口');
  assert.ok(markup.includes('data-about-close>关闭'),'需提供关闭按钮');
  // 版本读取失败时不冒充版本号，且注入内容全部转义。
  assert.ok(aboutDialogMarkup(null,null).includes('当前版本：版本未知'));
  assert.equal(aboutVersionLabel('v1.2.3'),'v1.2.3');
  assert.equal(aboutVersionLabel('  '),'版本未知');
  const injected=aboutDialogMarkup('<img src=x onerror=alert(1)>');
  assert.ok(!injected.includes('<img'));assert.ok(injected.includes('&lt;img'));
});

test('project page copy drops the stray period and about entry opens the info dialog',async()=>{
  const page=await readFile('web/index.html','utf8');
  const projects=page.slice(page.indexOf('id="page-projects"'));
  const intro=projects.slice(0,projects.indexOf('</main>'));
  assert.ok(!intro.includes('PROJECT SPACES'),'项目管理页眉题不再只有英文');
  assert.ok(intro.includes('APIX · 本地项目'));
  assert.ok(intro.includes('<h1>项目空间</h1>'),'项目空间标题不再带多余句点');
  assert.ok(!intro.includes('title-period'));
  assert.ok(intro.includes('绑定已有的本地目录，作为智能体与外部 Agent 的工作目录。'));
  assert.ok(!intro.includes('作为 外部 Agent'));
  // 左下角关于入口保留悬停 title 与可访问名。
  assert.ok(page.includes('id="open-about" aria-label="关于 ApiX Control Center" title="关于 ApiX Control Center · 版本与更新"'));
  // 关于入口不再只弹 SQLite toast，而是挂载信息弹窗并直达版本与更新分区。
  const os=await readFile('web/agent-os.js','utf8');
  assert.ok(os.includes("import {mountAboutDialog} from './dist/web/about-dialog.js';"));
  assert.ok(os.includes('mountAboutDialog({'));
  assert.ok(os.includes('openButton: $("#open-about")'));
  assert.ok(os.includes('#settings-app-updates'));
  assert.ok(!os.includes('ApiX Agent OS · 本地任务与运行数据保存在 SQLite'));
});
