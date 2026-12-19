import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve,join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {summary,speed,usageLines} from '../src/tui/usage.mjs';
import {layout,cells} from '../src/tui/layout.mjs';

test('请求输出速率只使用同一成功请求的计数和耗时',()=>{
  const example={status:'completed',outputTokens:41,durationMs:2000};
  assert.equal(speed(example),'20.5 tok/s');
  for(const change of [{status:'failed'},{status:'pending'},{durationMs:0},{outputTokens:null},{durationMs:null}])assert.equal(speed({...example,...change}),'—');
  assert.equal(speed({...example,outputTokens:0}),'0.0 tok/s');
});

test('会话总量不重复加缓存和推理，部分上报带标记，缺失不当作零',()=>{
  const session={calls:2,inputTokens:100,outputTokens:20,cachedInputTokens:40,reasoningTokens:5,incomplete:1,retries:0,failed:0,pending:0,durationMs:400};
  const data={usedTokens:20,windowTokens:80,usage:{session,recent:[{status:'completed',outputTokens:10,durationMs:200,model:'fixture'}]}};
  const state=summary(data);
  assert.equal(state.tokens,'120*');assert.equal(state.occupancy,'25.0%');assert.equal(state.rate,'50.0 tok/s');
  for(const n of [42,80,120]){
    const view=layout({paint:(_,s)=>s,state,width:()=>n,out:{rows:24}});
    assert.match(view.footer(),/50.0 tok\/s/);assert.ok(cells(view.footer())<=n);
  }
  session.outputTokens=null;
  assert.equal(summary(data).tokens,'—');
  assert.match(usageLines(data).join('\n'),/输出 —/);
});

test('终端 /usage 与实际服务账本核对，切新会话后用量隔离',{timeout:45000},async t=>{
  const app=await startDeliveryFixture({startupMs:25000,serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'},
    usage:{prompt_tokens:100,completion_tokens:20,prompt_tokens_details:{cached_tokens:40},completion_tokens_details:{reasoning_tokens:5}},
    decide:()=>({action:'finish',outcome:'completed',message:'统计测试完成'})});
  t.after(()=>app.close());
  const child=spawn(process.execPath,[resolve('src/tui/main.mjs'),'--port',new URL(app.origin).port],{cwd:app.project,windowsHide:true,env:{...process.env,APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  let output='';child.stdout.setEncoding('utf8').on('data',s=>{output+=s;});
  const done=new Promise(resolve=>child.once('close',resolve));
  child.stdin.end('统计测试\n/usage\n/new\n/tokens\n/exit\n');
  assert.equal(await done,0);
  const [,first,second]=output.split('Token 统计');
  assert.match(first,/当前会话\s+120 Token\s+输入 100\s+输出 20/);
  assert.match(first,/缓存读 40.*推理 5/);
  assert.match(second,/当前会话\s+暂无调用/);
  assert.match(second,/整个项目\s+120 Token/);
  const sessions=await app.request('/api/assistant/sessions?projectId='+app.projectId);
  const reports=await Promise.all(sessions.map(s=>app.request(`/api/assistant/sessions/${s.id}/context`)));
  const call=reports.flatMap(r=>r.usage.recent).find(r=>r.outputTokens===20);
  assert.ok(call);assert.ok(first.includes(speed(call)));
  const run=async(...args)=>promisify(execFile)(process.execPath,[resolve('src/tui/main.mjs'),'--port',new URL(app.origin).port,...args],{
    cwd:app.project,timeout:10000,windowsHide:true,env:{...process.env,APIX_DATA_DIR:join(app.dir,'data'),APIX_OWNER_TOKEN:''}});
  const id=sessions[reports.findIndex(r=>r.usage.session.calls>0)].id;
  assert.match((await run('--usage','--resume',id)).stdout,/当前会话\s+120 Token/);
  assert.match((await run('--usage')).stdout,/整个项目\s+120 Token/);
  await assert.rejects(run('--usage','--resume','unknown-session'),error=>error.code===1&&error.stdout.includes('找不到对应的活跃会话'));
  assert.ok((await run('--sessions')).stdout.includes('统计测试'));
  assert.equal((await app.request('/api/assistant/sessions?projectId='+app.projectId)).length,sessions.length);
});
