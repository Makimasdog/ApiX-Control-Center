import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cells} from '../src/tui/layout.mjs';
import {pickModel,renderQuickModel,renderModelPanel} from '../src/tui/model-panel.mjs';
import {modelCatalog} from '../src/tui/model-catalog.mjs';

test('旧服务同一连接只显示一组，预设不得标为已验证可用',async()=>{
  const baseUrl='https://provider.invalid/v1';
  const current={followsManager:true,settings:{model:'saved',baseUrl},models:[{id:'suggestion'}]};
  const client={get:async()=>({providers:[{baseUrl,models:[{id:'suggestion'}]}]})};
  const models=await modelCatalog(client,current,{agents:[{id:'apix',providerId:'profile'}],
    protocols:{apix:['openai-completions']},providers:[{name:'同一连接',model:'saved',id:'profile',version:1,baseUrl,apiType:'openai-completions'}]});
  const quick=renderQuickModel({models,columns:94,rows:20});
  assert.match(quick,/预设 +suggestion/);assert.doesNotMatch(quick,/可用 +suggestion/);
  const panel=renderModelPanel({models,columns:94,rows:20});
  assert.equal(panel.split('\n').filter(line=>line.includes('[x]')).length,1);
  assert.doesNotMatch(panel,/未保存/);
});
import {manageModels,resolveModelTarget} from '../src/tui/provider-actions.mjs';

function fixture(){
  const current={settings:{baseUrl:'https://local.invalid',model:'here'},models:[{id:'local'}],supportsProviderSelection:true};
  const providers=['one','two'].map(id=>({id,name:'同名',version:3,model:id,apiType:'openai-completions',
    baseUrl:`https://${id}.invalid`,models:[{id},{id:'shared'},{id:'local'},{id}]}));
  const client={safe:v=>v,conversationModel:async()=>current,get:async path=>path.includes('manager')?
    {providers:[{name:'预设',baseUrl:'https://preset.invalid',models:[{id:'preset'}]}]}:
    {providers,protocols:{apix:['openai-completions']}}};
  return {client,current,providers};
}

test('按 ID 优先当前连接，跨连接携带版本，拒绝重名、预设和旧服务误投',async()=>{
  const {client,current}=fixture();
  const resolve=id=>resolveModelTarget(client,current,id);
  assert.deepEqual(await resolve(' local '),{model:'local'});
  assert.deepEqual(await resolve('custom'),{model:'custom'});
  assert.deepEqual(await resolve('two'),{model:'two',providerId:'two',providerVersion:3});
  await assert.rejects(resolve('shared'),/同名.*\/model/);
  await assert.rejects(resolve('preset'),/\/providers/);
  current.selectedProviderId='one';current.selectedProviderVersion=3;
  assert.deepEqual(await resolve('shared'),{model:'shared',providerId:'one',providerVersion:3});
  current.selectedProviderVersion=2;
  await assert.rejects(resolve('shared'),/同名/);
  current.supportsProviderSelection=false;
  await assert.rejects(resolve('two'),/旧服务.*升级/);
  assert.deepEqual(await resolve('here'),{model:'here'});
});

const models=['alpha','beta','blocked'].map((id,i)=>({id,name:id,provider:'供应商',profileId:'profile'+i,profileVersion:1,
  current:i===0,available:i!==2,reason:i===2?'旧服务不支持切换':'',recent:i===1?0:-1,efforts:['high'],effort:'',contextWindow:64000}));
async function press(keys){
  const input=new PassThrough(),out=new PassThrough();out.columns=90;out.rows=20;
  let frame='';out.on('data',chunk=>{frame+=chunk;});
  const result=pickModel({models,input,out,quick:true});
  input.write(keys);
  const choice=await result;
  assert.equal(input.listenerCount('keypress'),0);assert.equal(out.listenerCount('resize'),0);
  return {choice,frame};
}

test('紧凑快选按最近排序、区分同名、显示上下文和强度，窄屏不越界',()=>{
  for(const columns of [23,24,40,66,120])for(const rows of [7,10,30]){
    const frame=renderQuickModel({models,columns,rows});
    assert.ok(frame.split('\n').length<=rows&&frame.split('\n').every(s=>cells(s)<columns),frame);
    if(columns<=40)assert.match(frame,/^2\/2 alpha/);
    if(columns>60){
      assert.match(frame,/最近.*beta.*2 供应商[\s\S]*●.*alpha.*1 供应商/);
      assert.match(frame,/当前.*64k ctx.*强度/);assert.doesNotMatch(frame,/blocked|Ctrl\+D/);
    }
  }
});

test('快选搜索保留目录索引，支持强度、取消、全局、手动和完整管理',async()=>{
  assert.deepEqual((await press('beta\x05\r')).choice,{index:1,effort:'high'});
  assert.deepEqual((await press('\x07')).choice,{global:true});
  assert.deepEqual((await press('\x0e')).choice,{manual:true});
  assert.equal((await press('\x1b')).choice,null);
  const blocked=await press('blocked\r\x03');
  assert.equal(blocked.choice,null);assert.match(blocked.frame,/旧服务不支持切换/);
  const full=await press('\x10\x03');assert.match(full.frame,/Ctrl\+D 删除/);
});

test('只在确认后按端口记录最近顺序，版本变化不恢复，管理入口保持旧 mock',async t=>{
  const old=process.env.APIX_DATA_DIR,dir=mkdtempSync(join(tmpdir(),'apix-models-'));
  process.env.APIX_DATA_DIR=dir;
  t.after(()=>{
    if(old===undefined)delete process.env.APIX_DATA_DIR;else process.env.APIX_DATA_DIR=old;
    rmSync(dir,{recursive:true,force:true});
  });
  const {client,providers}=fixture();
  let options;
  async function run(id,port=9101,action='',save=async(_,target)=>target){
    const ui={interactive:true,pickModel:async props=>{options=props;return id?{index:props.models.findIndex(m=>m.id===id)}:null;}};
    return manageModels({state:{},port,client,ui,info:()=>{}},save,null,action);
  }
  await run();assert.equal(options.quick,true);assert.deepEqual(readdirSync(dir),[]);
  await run(null,9101,'manage');assert.equal(options.quick,false);
  await assert.rejects(run('one',9101,'',async()=>{throw Error('failed');}));assert.deepEqual(readdirSync(dir),[]);
  assert.deepEqual(await run('one'),{model:'one',providerId:'one',providerVersion:3,reasoningEffort:''});
  await run('two');await run('one');await run();
  const recent=()=>options.models.filter(m=>m.recent>=0).sort((a,b)=>a.recent-b.recent).map(m=>m.id);
  assert.deepEqual(recent(),['one','two']);
  await run(null,9102);assert.deepEqual(recent(),[]);
  providers[0].version++;await run();assert.deepEqual(recent(),['two']);
  const data=JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]),'utf8'));
  assert.ok(data.length===2&&data.every(key=>/^[a-f0-9]{64}$/.test(key)));
});

test('旧服务手填其他供应商模型不会触发保存，全局仅显式恢复',async()=>{
  const {client,current}=fixture();
  current.supportsProviderSelection=false;
  const ui={interactive:true,ask:async()=>'two',pickModel:async props=>{
    assert.match(props.notice,/旧服务.*升级/);
    return {manual:true};
  }};
  const context={client,state:{},ui,problem:text=>text};
  assert.match(await manageModels(context,assert.fail,assert.fail),/旧服务/);
  ui.pickModel=async()=>({global:true});
  assert.deepEqual(await manageModels(context,(_,target)=>target,assert.fail),{useGlobal:true});
});

test('重复名称在发现和保存之前给出提示',async()=>{
  const {client}=fixture();
  const ui={interactive:true,addProvider:async(_,save)=>{
    await assert.rejects(save({name:' 同名 ',model:'x'}),{code:'DUPLICATE_PROVIDER'});
    return null;
  },pickModel:async()=>null};
  await manageModels({client,state:{},ui,info:()=>{}},null,null,'add');
});
