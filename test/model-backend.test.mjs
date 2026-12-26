import {test} from 'node:test';import assert from 'node:assert/strict';import {createServer} from 'node:http';
import {inferModel,directModelSettings} from '../dist/src/models/model-backend.js';

import {FaultError,classifyFault} from '../dist/src/recovery/fault-policy.js';
import {sseDecoder} from '../dist/src/models/sse-decoder.js';

test('every byte split preserves event boundaries and exactly one optional data space',()=>{
 const bytes=Buffer.from('\uFEFF: ping\r\nevent: text\rdata:  中🙂\r\ndata: B\r\n\r\ndata:C\r\rdata: incomplete\r');
 for(let i=0;i<=bytes.length;i++){
  const events=[],push=sseDecoder((name,data)=>{events.push([name,data]);return false;});
  push(bytes.subarray(0,i));push(bytes.subarray(i));
  assert.deepEqual(events,[['text',' 中🙂\nB'],['','C']],`split ${i}`);
 }
});

test('404 identifies endpoint/model configuration without leaking response text or retrying',async()=>fixture(async(settings,calls)=>{
 await assert.rejects(inferModel(settings,'fixture'),error=>error.message.includes('HTTP 404')&&error.message.includes('/proxy/v1/chat/completions')&&error.message.includes('使用当前应用配置')&&!error.message.includes('PRIVATE_BODY'));
 assert.equal(calls.length,1);
},(_req,res)=>{res.writeHead(404);res.end('PRIVATE_BODY');}));
async function fixture(work,handler){const calls=[];const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;calls.push({url:req.url,headers:req.headers,body:JSON.parse(raw)});await handler(req,res,calls.at(-1));});await new Promise(r=>server.listen(0,'127.0.0.1',r));const settings={provider:'apix-custom',model:'qwen3.8-27b',baseUrl:`http://127.0.0.1:${server.address().port}/proxy/v1`,apiType:'openai-completions',apiKeyEnv:''};try{await work(settings,calls);}finally{server.closeAllConnections();await new Promise(r=>server.close(r));}}
const frame=value=>`data: ${JSON.stringify(value)}\n\n`;
const chat=(content,finish_reason)=>frame({choices:[{delta:{content},finish_reason}]});
const done='data: [DONE]\n\n';
const stream=body=>(_req,res)=>{res.setHeader('Content-Type','text/event-stream');res.end(body);};

test('mixed CR, split CRLF, multiline data, comments, UTF-8 and coalesced usage',async()=>fixture(async settings=>{
 const parts=[];let attempt;
 assert.equal(await inferModel(settings,'test',p=>parts.push(p),{onAttempt:a=>attempt=a}),'中🙂文');
 assert.deepEqual(parts,['中🙂','文']);assert.equal(attempt.usageComplete,true);assert.equal(attempt.usage.outputTokens,4);
},async(_req,res)=>{
 res.setHeader('Content-Type','text/event-stream; charset=utf-8');
 const bytes=Buffer.from(': ping\r\nid: 1\rdata: {"choices":\r: ignored\rdata: [{"delta":{"content":"中🙂"}}]}\r\n\r');
 for(const byte of bytes){res.write(Buffer.of(byte));await new Promise(r=>setImmediate(r));}
 res.end('\n'+chat('文','stop')+frame({choices:[],usage:{prompt_tokens:3,completion_tokens:4}})+'data: [DONE]\r\r');
}));

test('trailing usage frame with empty duplicate stop choice succeeds and settles usage',async()=>fixture(async settings=>{
 const parts=[];let attempt;
 assert.equal(await inferModel(settings,'test',p=>parts.push(p),{onAttempt:a=>attempt=a}),'你好');
 assert.deepEqual(parts,['你好']);
 assert.equal(attempt.usageComplete,true);
 assert.equal(attempt.usage.inputTokens,512);
 assert.equal(attempt.usage.outputTokens,447);
 assert.equal(attempt.usage.reasoningTokens,410);
 assert.equal(attempt.transportObservation.terminal,true);
},stream(
 frame({choices:[{index:0,finish_reason:null,delta:{role:'assistant',content:'你好'}}]})
 +frame({choices:[{index:0,finish_reason:'stop',delta:{role:'assistant',content:'',reasoning:null}}]})
 +frame({choices:[{index:0,finish_reason:'stop',delta:{role:'assistant',content:''}}],usage:{prompt_tokens:512,completion_tokens:447,completion_tokens_details:{reasoning_tokens:410}}})
 +done
)));

for(const [name,apiType,body,expected] of [
 ['late bad finish','openai-completions',chat('ok','stop')+frame({choices:[{index:0,delta:{content:''},finish_reason:'length'}]})+done,'ok'],
 ['late tool call','openai-completions',chat('ok','stop')+frame({choices:[{index:0,delta:{tool_calls:[{arguments:'PRIVATE'}]},finish_reason:null}]})+done,'ok'],
 ['named error','openai-completions',chat('ok')+'event: error\n'+frame({message:'PRIVATE'})+chat('','stop')+done,'ok'],
 ['late content','openai-completions',chat('ok','stop')+chat('PRIVATE')+done,'ok'],
 ['tool finish','openai-completions',chat('PRIVATE','tool_calls')+done,''],
 ['standalone native call','openai-completions',frame({choices:[{delta:{tool_calls:[{arguments:'PRIVATE'}]}}]})+chat('ok','stop')+done,''],
 ['mixed tool finish','openai-completions',frame({choices:[{delta:{content:'PRIVATE',tool_calls:[{arguments:'PRIVATE'}]},finish_reason:'tool_calls'}]})+done,''],
 ['hidden block','anthropic-messages',frame({type:'content_block_start',index:0,content_block:{type:'thinking'}})+frame({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'PRIVATE'}}),''],
 ['conflicting event','openai-responses','event: response.function_call_arguments.delta\n'+frame({type:'response.output_text.delta',delta:'PRIVATE'}),''],
 ['invalid UTF-8','openai-completions',Buffer.concat([Buffer.from('data: {"choices":[{"delta":{"content":"'),Buffer.of(255),Buffer.from('"},"finish_reason":"stop"}]}\n\n'+done)]),''],
 ['failed response','openai-responses',frame({type:'response.failed',response:{error:{message:'PRIVATE'}}}),''],
 ['mismatched final','openai-responses',frame({type:'response.output_text.delta',delta:'ok'})+frame({type:'response.completed',response:{status:'completed',output:[]}}),'ok'],
 ['late Anthropic text','anthropic-messages',frame({type:'message_delta',delta:{stop_reason:'end_turn'}})+frame({type:'content_block_delta',delta:{type:'text_delta',text:'PRIVATE'}})+frame({type:'message_stop'}),''],
 ['partial terminal','openai-completions',chat('ok','stop')+'data: [DONE]\r\n','ok'],
 ['malformed JSON','openai-completions','data: {PRIVATE}\n\n',''],
 ['character limit','openai-completions',chat('ok')+chat('x'.repeat(99999),'stop')+done,'ok'],
 ['byte limit','openai-completions',':'+ 'x'.repeat(2*1024*1024)+'\n\n'+chat('ok','stop')+done,'']
])test(`SSE rejects ${name} without replay or leaking payload`,async()=>fixture(async(settings,calls)=>{
 let text='';const attempts=[];
 await assert.rejects(inferModel({...settings,apiType},'test',p=>text+=p,{onAttempt:a=>attempts.push(a)}),e=>!e.message.includes('PRIVATE'));
 assert.equal(text,expected);assert.equal(calls.length,1);assert.equal(attempts.length,1);assert.equal(attempts[0].usageComplete,false);assert.equal(attempts[0].transportObservation.terminal,false);
},stream(body)));

test('a retryable callback failure after delivery cannot replay text',async()=>fixture(async(settings,calls)=>{
 const retries=[],parts=[];
 await assert.rejects(inferModel(settings,'test',part=>{parts.push(part);throw new FaultError('callback',classifyFault(null,{kind:'model',status:503,safeToRetry:true}));},{maxAttempts:2,onRetry:r=>retries.push(r)}));
 assert.deepEqual(parts,['ok']);assert.equal(calls.length,1);assert.deepEqual(retries,[]);
},stream(chat('ok','stop')+done)));

test('Responses cannot emit output_text for a declared function call',async()=>fixture(async(settings,calls)=>{
 const parts=[];
 await assert.rejects(inferModel({...settings,apiType:'openai-responses'},'test',p=>parts.push(p)),e=>!e.message.includes('PRIVATE'));
 assert.deepEqual(parts,[]);assert.equal(calls.length,1);
},stream(frame({type:'response.output_item.added',output_index:0,item:{type:'function_call',id:'call'}})+frame({type:'response.output_text.delta',output_index:0,item_id:'call',delta:'PRIVATE'}))));

test('Responses abort in first callback stops coalesced events and preserves partial usage',async()=>fixture(async(settings,calls)=>{
 const controller=new AbortController(),parts=[],attempts=[];
 await assert.rejects(inferModel({...settings,apiType:'openai-responses'},'test',p=>{parts.push(p);controller.abort();},{signal:controller.signal,onAttempt:a=>attempts.push(a)}),/停止/);
 assert.deepEqual(parts,['one']);assert.equal(calls.length,1);assert.equal(attempts.length,1);
 assert.equal(attempts[0].usage.inputTokens,8);assert.equal(attempts[0].usageComplete,false);assert.equal(attempts[0].transportObservation.terminal,false);
},stream(frame({type:'response.created',response:{usage:{input_tokens:8,output_tokens:0}}})+frame({type:'response.output_item.added',output_index:0,item:{type:'message',role:'assistant',id:'msg'}})+frame({type:'response.output_text.delta',output_index:0,item_id:'msg',delta:'one'})+frame({type:'response.output_text.delta',delta:'two'}))));

test('Anthropic named events skip tool input and thinking, settle cumulative usage once',async()=>fixture(async(settings,calls)=>{
 const parts=[],attempts=[];
 assert.equal(await inferModel({...settings,apiType:'anthropic-messages'},'test',p=>parts.push(p),{onAttempt:a=>attempts.push(a)}),'AB');
 assert.deepEqual(parts,['A','B']);assert.equal(calls.length,1);assert.equal(attempts.length,1);
 assert.equal(attempts[0].usageComplete,true);assert.equal(attempts[0].usage.inputTokens,10);assert.equal(attempts[0].usage.outputTokens,6);
},stream([
 ['message_start',{message:{usage:{input_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:1,output_tokens:1}}}],
 ['content_block_start',{index:0,content_block:{type:'tool_use'}}],['content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:'PRIVATE'}}],['content_block_stop',{index:0}],
 ['content_block_start',{index:1,content_block:{type:'thinking'}}],['content_block_delta',{index:1,delta:{type:'thinking_delta',thinking:'PRIVATE'}}],['content_block_stop',{index:1}],
 ['content_block_start',{index:2,content_block:{type:'text',text:'A'}}],['content_block_delta',{index:2,delta:{type:'text_delta',text:'B'}}],['content_block_stop',{index:2}],
 ['message_delta',{delta:{stop_reason:'stop_sequence'},usage:{output_tokens:6}}],['message_stop',{}]
].map(([type,data])=>`event: ${type}\r${frame(data)}`).join(''))));

const finals={
  'openai-completions':text=>({choices:[{finish_reason:'stop',message:{content:text}}]}),
  'openai-responses':text=>({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]}),
  'anthropic-messages':text=>({stop_reason:'end_turn',content:[{type:'thinking',thinking:'hidden'},{type:'text',text}]})
};
for(const api of Object.keys(finals))test(`${api} direct HTTP preserves model, base path, credentials and public text`,async()=>{
  const previous=process.env.APIX_TEST_DIRECT_KEY;process.env.APIX_TEST_DIRECT_KEY='fixture-direct-secret';
  try{await fixture(async(settings,calls)=>{
    const text=await inferModel({...settings,apiType:api,apiKeyEnv:'APIX_TEST_DIRECT_KEY'},'host task');assert.equal(text,'实际答复');assert.equal(calls.length,1);const c=calls[0];
    assert.equal(c.body.model,'qwen3.8-27b');assert.equal(c.body.tools,undefined);assert.equal(c.body.stream,true);
    assert.equal(c.headers[api==='anthropic-messages'?'x-api-key':'authorization'],api==='anthropic-messages'?'fixture-direct-secret':'Bearer fixture-direct-secret');
    assert.equal(c.url,'/proxy/v1/'+(api==='openai-completions'?'chat/completions':api==='openai-responses'?'responses':'messages'));
    if(api==='openai-responses'){assert.equal(c.body.input,'host task');assert.equal(c.body.store,false);}else assert.equal(c.body.messages.at(-1).content,'host task');
  },(_req,res)=>res.end(JSON.stringify(finals[api]('实际答复'))));}finally{if(previous===undefined)delete process.env.APIX_TEST_DIRECT_KEY;else process.env.APIX_TEST_DIRECT_KEY=previous;}
});
for(const api of Object.keys(finals))test(`${api} parses real SSE and requires a successful terminal event`,async()=>{
  await fixture(async(settings)=>{let parts='',attempt;assert.equal(await inferModel({...settings,apiType:api},'stream',p=>parts+=p,{onAttempt:value=>attempt=value}),'中文');assert.equal(parts,'中文');assert.equal(attempt.transportObservation.terminal,true);assert.equal(attempt.transportObservation.responseHeaders,true);},(_req,res)=>{
    const events=api==='openai-completions'?[{choices:[{index:0,delta:{reasoning_content:'hidden',content:'中文'}}]},{choices:[{index:0,delta:{},finish_reason:'stop'}]},'[DONE]']:api==='openai-responses'?[{type:'response.reasoning_text.delta',delta:'hidden'},{type:'response.output_text.delta',delta:'中文'},{type:'response.completed',response:finals[api]('中文')}]:[{type:'content_block_delta',delta:{type:'thinking_delta',thinking:'hidden'}},{type:'content_block_delta',delta:{type:'text_delta',text:'中文'}},{type:'message_delta',delta:{stop_reason:'end_turn'}},{type:'message_stop'}];
    const bytes=Buffer.from(events.map(e=>'data: '+(typeof e==='string'?e:JSON.stringify(e))+'\r\n\r\n').join(''));res.setHeader('Content-Type','text/event-stream');for(let i=0;i<bytes.length;i+=7)res.write(bytes.subarray(i,i+7));res.end();
  });
});
test('missing config, missing key and unsafe URL fail before making a request',async()=>{
  assert.throws(()=>directModelSettings({provider:'',model:'',baseUrl:'',apiType:'openai-completions',apiKeyEnv:''}),/配置 ApiX/);
  await fixture(async(settings,calls)=>{
    for(const change of [{baseUrl:'https://remote.invalid/v1'},{baseUrl:settings.baseUrl+'?key=x'},{apiKeyEnv:'APIX_MISSING_DIRECT_FIXTURE_KEY'}])await assert.rejects(inferModel({...settings,...change},'task'));
    assert.equal(calls.length,0);await assert.rejects(inferModel(settings,'x'.repeat(524289)),/512 KiB/);assert.equal(calls.length,0);
  },(_req,res)=>res.end('{}'));
});
test('HTTP errors and redirects never expose provider text or repeat the request',async()=>{
  for(const status of [401,429,500,302])await fixture(async(settings,calls)=>{await assert.rejects(inferModel(settings,'task',undefined,{maxAttempts:1}),e=>!e.message.includes('provider-private-secret'));assert.equal(calls.length,1);},(_req,res)=>{res.writeHead(status,{Location:'/other'});res.end('provider-private-secret');});
});
test('401 and 403 name the failed model and reason without leaking key or upstream body',async()=>{
  process.env.APIX_TEST_401_SECRET='sk-fixture-secret-9f8e7d';
  try{
    for(const [status,reason] of [[401,'认证失败'],[403,'访问被拒绝']])await fixture(async(settings,calls)=>{
      await assert.rejects(inferModel({...settings,apiKeyEnv:'APIX_TEST_401_SECRET'},'task',undefined,{maxAttempts:1}),e=>e.fault.category==='authentication'&&e.message.includes(`HTTP ${status}`)&&e.message.includes(reason)&&e.message.includes(settings.model)&&!e.message.includes('sk-fixture-secret-9f8e7d')&&!e.message.includes('upstream-private'));
      assert.equal(calls.length,1);
    },(_req,res)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'invalid key sk-fixture-secret-9f8e7d upstream-private'}}));});
  }finally{delete process.env.APIX_TEST_401_SECRET;}
});
test('broken, failed and truncated model replies cannot become successful output',async()=>{
  const bad=[['application/json','{"choices":[{"finish_reason":"length","message":{"content":"partial"}}]}'],['application/json','{"error":{"message":"provider-private-secret"}}'],['application/json','{"choices":[{"finish_reason":"stop","message":{"content":"'+'x'.repeat(100001)+'"}}]}'],['text/event-stream','data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'],['text/event-stream','data: {"type":"error","error":{"message":"private"}}\n\n'],['application/json','x'.repeat(2*1024*1024+1)]];
  for(const [type,body] of bad)await fixture(async(settings)=>assert.rejects(inferModel(settings,'task',()=>{})),(_req,res)=>{res.setHeader('Content-Type',type);res.end(body);});
});
test('deadline includes response body and explicit abort cancels the HTTP call',async()=>{
  await fixture(async(settings)=>{await assert.rejects(inferModel(settings,'task',undefined,{timeoutMs:40}),/超时/);const stop=new AbortController();stop.abort();await assert.rejects(inferModel(settings,'task',undefined,{signal:stop.signal}),/停止/);},(_req,res)=>{res.setHeader('Content-Type','application/json');res.write('{');});
});
test('explicit provider quota codes survive sanitization without exposing provider error messages',async()=>{
  for(const stream of [false,true])await fixture(async(settings)=>assert.rejects(inferModel(settings,'task'),e=>e.fault.category==='rate_limit'&&!e.message.includes('private-key')),
    (_req,res)=>{const value={type:'error',error:{type:'rate_limit_error',message:'private-key'}};res.setHeader('Content-Type',stream?'text/event-stream':'application/json');res.end(stream?'data: '+JSON.stringify(value)+'\n\n':JSON.stringify(value));});
});


test('transient HTTP errors retry at most three attempts before any tools, then return one answer',async()=>{
 let attempt=0;await fixture(async(settings,calls)=>{const retries=[],answer=await inferModel(settings,'task',undefined,{onRetry:r=>retries.push(r)});assert.equal(answer,'recovered');assert.equal(calls.length,3);assert.deepEqual(retries.map(r=>r.attempt),[2,3]);assert(retries.every(r=>r.delayMs>=375&&r.fault.retryable));},(_req,res)=>{if(++attempt<3){res.writeHead(503,{'Retry-After':'0'});res.end('{}');}else res.end(JSON.stringify(finals['openai-completions']('recovered')));});
});
test('quota is not throttling; Retry-After and abort/deadline prevent blind retries',async()=>{
 await fixture(async(settings,calls)=>{await assert.rejects(inferModel(settings,'task'),e=>e.fault.category==='quota');assert.equal(calls.length,1);},(_req,res)=>{res.writeHead(429);res.end(JSON.stringify({error:{code:'insufficient_quota',message:'private'}}));});
 await fixture(async(settings,calls)=>{await assert.rejects(inferModel(settings,'task',undefined,{timeoutMs:100}),e=>e.fault.category==='rate_limit');assert.equal(calls.length,1);},(_req,res)=>{res.writeHead(429,{'Retry-After':'120'});res.end('{}');});
 await fixture(async(settings,calls)=>{const stop=new AbortController();await assert.rejects(inferModel(settings,'task',undefined,{signal:stop.signal,onRetry:()=>stop.abort()}),/停止/);assert.equal(calls.length,1);},(_req,res)=>{res.writeHead(503);res.end('{}');});
});
test('partial model output is never appended twice by transport retry',async()=>fixture(async(settings,calls)=>{let text='';await assert.rejects(inferModel(settings,'task',part=>text+=part));assert.equal(text,'partial');assert.equal(calls.length,1);},(_req,res)=>{res.setHeader('Content-Type','text/event-stream');res.end('data: '+JSON.stringify({choices:[{delta:{content:'partial'}}]})+'\n\n');}));
