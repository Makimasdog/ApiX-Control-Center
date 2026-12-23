import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createAssistantLoop} from '../dist/src/assistant/assistant-loop.js';
import {inferModel} from '../dist/src/models/model-backend.js';
import http from 'node:http';
import {createLiveAnswer,createPublicNote} from '../dist/src/assistant/live-answer.js';
import {applyTurnFrame,visibleLocalSends,recoverDraftWithoutClobber} from '../dist/web/assistant-stream.js';
import {assistantTimeline} from '../dist/web/assistant-view.js';
import {codingFixture,finish,action} from './coding-harness.mjs';

test('公开进度提取器支持任意字段顺序并拒绝嵌套 message、参数与敏感信息',()=>{
  const p=createPublicNote();
  const parts=['{"action":"tool",','"tool":"read_file",','"args":{"path":"src/a.ts","message":"不应泄露"},','"message":"先读取入口文件"}'];
  for(const part of parts){p.onDelta(part);}
  assert.equal(p.read(),'先读取入口文件');

  const leaky=createPublicNote();
  leaky.onDelta('{"action":"tool","message":"准备调用接口 token=abc123456"}');
  assert.equal(leaky.read(),undefined);

  const chat=createLiveAnswer();
  chat.onDelta('{"outcome":"completed","action":"finish","message":"你好，测试正常"}');
  assert.equal(chat.read(),'你好，测试正常');
});

test('openai-responses 供应商公开摘要走独立回调，不混入正文或思维链原文', async () => {
  const sse = (name, data) => 'event: ' + name + '\ndata: ' + JSON.stringify({ ...data, type: name }) + '\n\n';
  const full = JSON.stringify({ action: 'finish', outcome: 'completed', message: '正式回答' });
  const server = http.createServer(async (_req, res) => {
    for await (const _ of _req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sse('response.reasoning_summary_text.delta', { delta: '公开摘要：' }));
    res.write(sse('response.reasoning_summary_text.delta', { delta: '先确认问题' }));
    res.write(sse('response.output_text.delta', { delta: full }));
    res.write(sse('response.completed', { response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: full }] }] } }));
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const summaries = [], deltas = [];
    const answer = await inferModel({ provider: 'apix-custom', model: 'fixture', apiType: 'openai-responses', apiKeyEnv: '', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' }, 'p', d => deltas.push(d), { onSummary: s => summaries.push(s), maxAttempts: 1, timeoutMs: 5000 });
    assert.equal(answer, full);
    assert.equal(deltas.join(''), full);
    assert.equal(summaries.join(''), '公开摘要：先确认问题');
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});

test('流帧状态机处理差量、重同步、进度更新与跨轮次隔离',()=>{
  let s=null;
  const first=applyTurnFrame(s,4,'snapshot',{version:4,text:'你好',note:'开始',phase:'generating'});
  s=first.state;assert.equal(s.text,'你好');
  s=applyTurnFrame(s,4,'delta',{version:4,offset:2,text:'，世界'}).state;
  assert.equal(s.text,'你好，世界');
  const wrongOffset=applyTurnFrame(s,4,'delta',{version:4,offset:1,text:'错'});
  assert.equal(wrongOffset.resync,true);assert.equal(wrongOffset.state.text,'你好，世界');
  assert.equal(applyTurnFrame(s,4,'reset',{version:3,text:'旧轮次'}).state,s);
  s=applyTurnFrame(s,4,'progress',{version:4,note:'补充说明',summary:'公开摘要',tool:'list_files',phase:'tool'}).state;
  assert.equal(s.summary,'公开摘要');assert.equal(s.tool,'list_files');
  assert.equal(applyTurnFrame(s,4,'done',{version:4}).done,true);
});

test('乐观消息按 requestId 去重并限定会话，恢复草稿不覆盖新输入',()=>{
  const base={clientId:'c1',requestId:'r1',projectId:'p1',sessionId:'s1',content:'原文',rawDraft:'原文',format:'plain',status:'failed',createdAt:1};
  assert.equal(visibleLocalSends([base],'p1','s1',[]).length,1);
  assert.equal(visibleLocalSends([base],'p1','s2',[]).length,0);
  assert.equal(visibleLocalSends([base],'p1','s1',[{role:'user',kind:'message',body:{requestId:'r1'}}]).length,0);

  assert.deepEqual(recoverDraftWithoutClobber('用户新输入','已存草稿','失败草稿'),{inputValue:'用户新输入',draftValue:'已存草稿',restoredToInput:false});
  assert.deepEqual(recoverDraftWithoutClobber('','其他来源草稿','失败草稿'),{inputValue:'失败草稿',draftValue:'其他来源草稿',restoredToInput:true});

  const html=assistantTimeline([
    {id:1,role:'user',kind:'message',body:{content:'你好'}},
    {id:2,role:'assistant',kind:'answer',body:{content:'你好呀',publicSummary:'公开摘要内容'},created_at:'2026-12-23T06:00:00.000Z'},
  ],[],'s1',{settled:true,live:null,optimistic:[{...base,status:'failed',error:'HTTP 503'}]});
  assert(html.includes('模型公开摘要'));assert(html.includes('公开摘要内容'));
  assert(html.includes('data-retry-send'));assert(html.includes('恢复草稿到输入框'));
});

test('你好、test 与 20 轮连续普通聊天不触发基线、契约验收或常驻错误',async()=>{
  await codingFixture(async h=>{
    const messages=['你好','test','测试','测试一下','闲聊','ping','讲个笑话','谢谢','你是谁',...Array.from({length:11},(_,i)=>'你好 第'+(i+1)+'轮')];
    for(let i=0;i<messages.length;i++){
      h.queue({...finish,message:'普通回复 '+(i+1)});
      await h.service.message(h.id,{content:messages[i],requestId:'chat-req-'+i});
      const s=await h.idle();
      assert.equal(s.status,'completed',messages[i]);
      assert.equal(s.completionReview,null);
      assert.equal(s.needs_verification,0);
      assert.equal(s.events.at(-1).body.content,'普通回复 '+(i+1));
    }
    const all=h.db.prepare("SELECT kind,body FROM assistant_events WHERE session_id=?").all(h.id);
    assert.equal(all.filter(e=>e.kind==='review_snapshot').length,0);
    assert.equal(all.filter(e=>e.kind==='completion_rejected').length,0);
    assert.equal(all.filter(e=>e.kind==='completion_unobserved').length,0);
    assert.equal(all.filter(e=>e.kind==='error').length,0);

    // 明确工程请求仍走真实审批与编码检查路径。
    h.policy({mode:'ask_approval',version:2});
    h.queue(action('write_file',{path:'src/x.txt',content:'x'}),{...finish,message:'已完成并检查'});
    await h.service.message(h.id,{content:'请修改文件 src/x.txt'});
    const pending=await h.idle();
    assert.equal(pending.status,'waiting_user');
    assert.equal(pending.pending.kind,'approval');
  });
});

test('普通非工程问答不只靠白名单：通用咨询与创作不触发基线、验收或契约噪音',async()=>{
  await codingFixture(async h=>{
    const messages=['帮我想三个适合周末去的城市','写一句鼓励自己的话','讲一下光合作用','介绍几种常见的咖啡豆','总结一下今天适合做什么','你觉得猫为什么喜欢晒太阳'];
    for(let i=0;i<messages.length;i++){
      h.queue({...finish,message:'通用回答 '+(i+1)});
      await h.service.message(h.id,{content:messages[i],requestId:'general-chat-'+i});
      const s=await h.idle();
      assert.equal(s.status,'completed',messages[i]);
      assert.equal(s.completionReview,null,messages[i]);
      assert.equal(s.needs_verification,0,messages[i]);
      assert.equal(s.events.at(-1).body.content,'通用回答 '+(i+1));
    }
    const all=h.db.prepare("SELECT kind,body FROM assistant_events WHERE session_id=?").all(h.id);
    assert.equal(all.filter(e=>e.kind==='review_snapshot').length,0,'普通非工程问答不应冻结工作区快照');
    assert.equal(all.filter(e=>e.kind==='completion_rejected').length,0);
    assert.equal(all.filter(e=>e.kind==='completion_unobserved').length,0);
    // 明确工程操作仍走完整审批与基线流程。
    h.policy({mode:'ask_approval',version:2});
    h.queue(action('write_file',{path:'src/general-check.txt',content:'x'}),{...finish,message:'已完成并检查'});
    await h.service.message(h.id,{content:'请修改文件 src/general-check.txt'});
    const pending=await h.idle();
    assert.equal(pending.status,'waiting_user');
    assert.equal(pending.pending.kind,'approval');
  });
});

test('慢流式正文、公开进度与供应商公开摘要通过 turnStream 推送并随正式回复留档', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apix-live-stream-')), file = join(dir, 'db.sqlite'), db = new DatabaseSync(file);
  let service;
  try {
    db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY);INSERT INTO projects VALUES ('p')");
    const store = { db, row: (q, ...a) => db.prepare(q).get(...a), rows: (q, ...a) => db.prepare(q).all(...a), now: () => new Date().toISOString() };
    const json = JSON.stringify({ action: 'finish', outcome: 'completed', message: '完整慢流式回答，逐字可见且不泄露隐藏推理。' });
    service = createAssistantLoop({ ...store,
      policy: () => ({ mode: 'full_access', version: 1 }), describe: () => ({}), fingerprint: () => 'same',
      child: () => ({ complete: false }), stopChild: () => {},
      infer: async (_p, _prompt, signal, _sid, _usage, _desc, onDelta, onSummary) => {
        onSummary?.('先判断用户意图，再组织自然语言回复。');
        for (let i = 0; i < json.length; i += 4) {
          if (signal?.aborted) break;
          onDelta?.(json.slice(i, i + 4), 'APIX_LIVE_TEST_KEY');
          await new Promise(r => setTimeout(r, 35));
        }
        return json;
      },
    });
    const id = (await service.create({ projectId: 'p' })).id;
    await service.message(id, { content: '你好' });
    const sent = db.prepare('SELECT version FROM assistant_sessions WHERE id=?').get(id);
    const source = service.turnStream(id, 'p');
    assert.equal(source.read().version, sent.version);
    const observed = [];
    let done;
    for (let i = 0; i < 300; i++) {
      const snap = source.read();
      observed.push(snap);
      const st = db.prepare('SELECT status FROM assistant_sessions WHERE id=?').get(id).status;
      if (st !== 'running') { done = await service.details(id); break; }
      await new Promise(r => setTimeout(r, 20));
    }
    assert(done, '慢流式推理应在期限内完成');
    assert(observed.some(s => s.summary.includes('先判断用户意图')), '流式期间应推送公开摘要');
    assert(observed.some(s => s.text.length >= 4 && json.includes(s.text)), '完成前应能读到增量正文');
    assert(!observed.some(s => s.text.includes('reasoning_content')), '不得转发隐藏推理字段');
    assert.equal(done.status, 'completed');
    assert.equal(done.liveAnswer, undefined);
    const answer = done.events.find(e => e.kind === 'answer');
    assert.equal(answer.body.content, '完整慢流式回答，逐字可见且不泄露隐藏推理。');
    assert.match(answer.body.publicSummary, /先判断用户意图/);
  } finally {
    db.close();
    assert(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
