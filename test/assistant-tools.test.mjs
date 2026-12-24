import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,symlinkSync} from 'node:fs';import {join,resolve} from 'node:path';import {tmpdir} from 'node:os';
import {fileTool,projectPath,projectFingerprint,projectInstructions,skillsFor,commandTool} from '../dist/src/assistant/assistant-tools.js';
import {assistantTimeline,approvalLabel,toolResultSucceeded} from '../dist/web/assistant-view.js';
test('file tools enforce real project boundaries, full reads, skills and instruction loading',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apix-assistant-tools-')),root=join(dir,'project');mkdirSync(root);
  try{
    writeFileSync(join(root,'AGENTS.md'),'Follow project contracts');fileTool(root,'write_file',{path:'src/a.txt',content:'good'});assert.equal(fileTool(root,'read_file',{path:'src/a.txt'}).content,'good');
    assert.throws(()=>projectPath(root,'../outside',true),/越过/);assert.throws(()=>projectPath(root,'.env',true),/凭据/);
    const outside=join(dir,'outside');mkdirSync(outside);symlinkSync(outside,join(root,'linked'),process.platform==='win32'?'junction':'dir');assert.throws(()=>projectPath(root,'linked/secret',true),/链接/);
    mkdirSync(join(root,'.apix/skills/check'),{recursive:true});writeFileSync(join(root,'.apix/skills/check/SKILL.md'),'---\nname: 检查技能\ndescription: 使用实际证据\nwhen_to_use: 需要验证时\n---\nRead actual evidence; cannot grant permission');
    mkdirSync(join(root,'.apix/skills/plain'),{recursive:true});writeFileSync(join(root,'.apix/skills/plain/SKILL.md'),'# 标题\n第一条实际说明\n第二条');
    const skills=skillsFor(root);assert.equal(skills.length,2);const check=skills.find(s=>s.id==='check');assert.equal(check.name,'检查技能');assert.equal(check.description,'使用实际证据');assert.equal(check.when,'需要验证时');assert.equal(skills.find(s=>s.id==='plain').description,'第一条实际说明');
    assert.equal(fileTool(root,'load_skill',{id:'check'}).authority,'context_only');assert.equal(fileTool(root,'load_skill',{id:'检查技能'}).authority,'context_only');assert.equal(projectInstructions(root)[0].content,'Follow project contracts');
    writeFileSync(join(root,'big'),'x'.repeat(20001));assert.throws(()=>fileTool(root,'read_file',{path:'big'}),/完整/);
  }finally{assert(resolve(dir).startsWith(resolve(tmpdir())));rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
test('actual commands produce exit evidence and fingerprints change with the files',async()=>{
  const root=mkdtempSync(join(tmpdir(),'apix-assistant-command-'));try{
    writeFileSync(join(root,'a.txt'),'first');const first=projectFingerprint(root);writeFileSync(join(root,'a.txt'),'second');assert.notEqual(projectFingerprint(root),first);
    const result=await commandTool(root,{executable:'node',args:['-e',"const fs=require('node:fs');if(fs.readFileSync('a.txt','utf8')!=='second')process.exit(1);console.log('actual check passed')"]},process.env,new AbortController().signal);assert.equal(result.exitCode,0);assert.match(result.output,/actual check passed/);
    const failed=await commandTool(root,{executable:'node',args:['-e','process.exit(2)']},process.env,new AbortController().signal);assert.equal(failed.exitCode,2);
    const secret='fixture-secret-never-publish';const redacted=await commandTool(root,{executable:'node',args:['-e',"process.stdout.write('fixture-secret-');setTimeout(()=>{process.stdout.write('never-publish');process.stdout.write(Buffer.from('中文').subarray(0,2));setTimeout(()=>process.stdout.write(Buffer.from('中文').subarray(2)),10)},10)"]},{...process.env,APIX_TEST_SECRET:secret},new AbortController().signal);
    assert(!redacted.output.includes(secret));assert.match(redacted.output,/<redacted>中文/);
  }finally{rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
test('timeline escapes user, tool and model data and does not turn text into controls',()=>{
  const html=assistantTimeline([{id:1,role:'user',kind:'message',body:{content:'<img onerror=alert(1)>'}},{id:2,role:'tool',kind:'tool_result',body:{tool:'<script>',ok:false,result:'<script>'}}]);assert(!html.includes('<img'));assert(!html.includes('<script>'));assert(html.includes('&lt;img'));
  assert.equal(approvalLabel('approval','write_file'),'仅批准这一次');assert.equal(approvalLabel('approval','configure_agents'),'授权此项目并继续');
  assert.equal(toolResultSucceeded({ok:true,result:{exitCode:1}}),false);assert.equal(toolResultSucceeded({ok:true,result:{exitCode:0,truncated:true}}),false);assert.equal(toolResultSucceeded({ok:true,result:{exitCode:0}}),true);
  assert.equal(toolResultSucceeded({ok:true,result:{exitCode:0,passed:false}}),false);for(const facts of [{executionComplete:false},{sideEffectsNeedReview:true},{evidencePersisted:false}])assert.equal(toolResultSucceeded({ok:true,result:{exitCode:0,...facts}}),false);assert.equal(approvalLabel('approval','configure_verification'),'批准此验收契约');
  const evidence=assistantTimeline([{id:3,role:'system',kind:'verification_evidence',body:{checkId:'<script>',verificationStatus:'failed',passed:false,outputRef:'evidence'}}]);assert(evidence.includes('! 可信检查'));assert(!evidence.includes('<script>'));assert(evidence.includes('data-output-reference="evidence"'));
});

test('timeline keeps public progress and hides protocol repair while keeping failures, user prompts and answers visible',()=>{
  let id=0;
  const event=(kind,role,body,created_at)=>({id:++id,kind,role,body,created_at});
  const markup=assistantTimeline([
    event('message','user',{content:'查找入口'}),
    event('activity','assistant',{content:'检查根目录'}),
    event('tool_started','assistant',{tool:'list_files',args:{}},'2026-11-20T08:00:00.000Z'),
    event('tool_result','tool',{tool:'list_files',ok:true,result:{files:['app.py']}}),
    event('protocol_repair','system',{content:'正在纠正格式'}),
    event('activity','assistant',{content:'定位入口'}),
    event('tool_started','assistant',{tool:'read_file',args:{path:'app.py'}}),
    event('tool_result','tool',{tool:'read_file',ok:true,result:{path:'app.py',outputRef:'source'}},'2026-11-20T08:00:02.100Z'),
    event('tool_result','tool',{tool:'read_file',ok:false,error:'文件不存在'}),
    event('request','assistant',{question:'是否继续'}),
    event('answer','assistant',{content:'完成检查'})
  ]);
  assert.equal((markup.match(/data-execution-record=/g)??[]).length,1);
  assert.equal((markup.match(/class="assistant-message/g)??[]).length,4);
  assert.equal((markup.match(/class="assistant-turn-head/g)??[]).length,1);
  assert(markup.indexOf('class="assistant-turn"')<markup.indexOf('data-execution-record='));
  for(const text of ['2 次工具调用','read_file(app.py)','用时 2.1 秒','定位入口','data-output-reference="source"','文件不存在','是否继续','完成检查'])assert(markup.includes(text),text);
  assert.doesNotMatch(markup,/格式纠正|正在纠正格式/);
  assert(markup.indexOf('文件不存在')>markup.indexOf('data-output-reference="source"'));
});

test('timeline only marks a settled, uninterrupted last turn as the conclusion block',()=>{
  let id=0;
  const event=(kind,role,body)=>({id:++id,kind,role,body,created_at:'2026-11-26T12:00:00.000Z'});
  const base=[
    event('message','user',{content:'改一下入口'}),
    event('tool_started','assistant',{tool:'read_file',args:{path:'a.ts'}}),
    event('tool_result','tool',{tool:'read_file',ok:true,result:{path:'a.ts'}}),
    event('message','assistant',{content:'入口已经改完，检查通过。'})
  ];
  const settled=assistantTimeline(base,[],'',{settled:true});
  assert.equal((settled.match(/assistant-turn-conclusion/g)??[]).length,1);
  assert(settled.includes('本轮收口'));
  assert(settled.includes('入口已经改完，检查通过。'));
  // 仍在执行、门禁阻断、末条不是助手消息时都不升格，避免把中途汇报误标成结论。
  assert(!assistantTimeline(base,[],'',{settled:false}).includes('本轮收口'));
  assert(!assistantTimeline(base,[],'',{settled:true,blocked:true}).includes('本轮收口'));
  const failed=[...base.slice(0,3),event('tool_result','tool',{tool:'read_file',ok:false,error:'读取失败'})];
  assert(!assistantTimeline(failed,[],'',{settled:true}).includes('本轮收口'));
  const asked=[event('message','user',{content:'选哪个'}),event('request','assistant',{question:'请选择方案'})];
  assert(!assistantTimeline(asked,[],'',{settled:true}).includes('本轮收口'));
  // 后面还有新一轮时，前一轮保持普通样式。
  const continued=assistantTimeline([...base,event('message','user',{content:'继续'}),(event('message','assistant',{content:'继续处理中'}),{id:99,kind:'message',role:'assistant',body:{content:'继续处理中'},created_at:'2026-11-26T12:01:00.000Z'})],[] ,'',{settled:true});
  assert.equal((continued.match(/assistant-turn-conclusion/g)??[]).length,1);
});

test('主助手只在当前用户消息后显示本轮公开操作，隐藏内部事件与工具私有数据',()=>{
  const events=[];
  const add=(role,kind,body)=>events.push({id:events.length+1,role,kind,body});
  add('user','task_started',{description:'首次'});
  add('user','message',{content:'第一问',requestId:'req1'});
  add('assistant','answer',{content:'第一答'});
  add('user','task_started',{});
  const live={text:'第二答',summary:'公开概述'};
  const optimistic=[{status:'sending',content:'第二问',requestId:'req2'}];
  const check=html=>{
    assert.match(html,/第一问.*第一答.*第二问.*公开概述.*第二答/s);
    assert.equal(html.split('第二问').length,2);
    assert.doesNotMatch(html,/任务已开始|上下文占用|task_baseline|internal_event|PRIVATE|可信验证|任务基线|reasoning|apiKey|password/);
  };
  check(assistantTimeline(events,[],'s',{live,optimistic}));
  add('user','message',{content:'第二问',requestId:'req2'});
  check(assistantTimeline(events,[],'s',{live,optimistic}));
  add('system','task_baseline_limited',{});
  add('system','context_budget',{});
  add('system','internal_event',{content:'PRIVATE'});
  add('assistant','activity',{content:'检查文件',reasoning:'PRIVATE'});
  add('assistant','tool_started',{tool:'read_file',args:{path:'src/main.ts',startLine:7,apiKey:'PRIVATE'}});
  add('assistant','tool_started',{tool:'run_command',args:{executable:'node',args:['slow.cjs'],env:{password:'PRIVATE'}}});
  add('system','command_intent',{displayCommand:'node slow.cjs'});
  add('tool','tool_result',{tool:'run_command',result:{output:'password=PRIVATE\n通过 <ok>',reasoning:'PRIVATE'}});
  add('assistant','tool_started',{tool:'run_command',args:{executable:'node',args:['--password','PRIVATE']}});
  add('system','completion_unobserved',{content:'任务基线'});
  add('tool','completion_rejected',{error:'PRIVATE'});
  add('assistant','answer',{content:'交付尚未通过可信验证，需要审查。请核对验收契约。'});
  const html=assistantTimeline(events,[],'s',{live});
  check(html);
  assert.match(html,/第二问.*检查文件.*read_file src\/main.ts · startLine=7.*node slow.cjs.*通过 &lt;ok&gt;.*仍需核对.*第二答/s);
});
