import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';

// 直接转译 TS 源文件，不依赖 dist 构建产物即可运行。
const source=await readFile(new URL('../web/connection-test.ts',import.meta.url),'utf8');
const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
const {connectionTestGate,isLoopbackBaseUrl}=await import('data:text/javascript;base64,'+Buffer.from(outputText).toString('base64'));

test('本地回环且无密钥的连接测试只需一次明确点击，不要求收费批准',()=>{
  for(const baseUrl of ['http://127.0.0.1:8000/v1','http://localhost:11434/v1','http://[::1]:9000/v1','http://127.0.0.1:8000']){
    const gate=connectionTestGate(baseUrl,'');
    assert.equal(gate.local,true,baseUrl);
    assert.equal(gate.keyless,true,baseUrl);
    assert.equal(gate.free,true,baseUrl);
    assert.equal(gate.requiresApproval,false,baseUrl);
    assert.match(gate.hint,/本地连接测试，通常不产生云端费用/);
  }
});

test('远程服务或带密钥的连接保留收费确认护栏',()=>{
  const remote=connectionTestGate('https://api.example.com/v1','DEEPSEEK_API_KEY');
  assert.equal(remote.local,false);
  assert.equal(remote.free,false);
  assert.equal(remote.requiresApproval,true);
  assert.match(remote.hint,/可能产生模型费用/);
  // 远程服务即使没有配置密钥环境变量也不能跳过确认。
  assert.equal(connectionTestGate('https://api.example.com/v1','').requiresApproval,true);
  // 本地回环但配了密钥：可能转发到付费服务，仍要确认。
  const localWithKey=connectionTestGate('http://127.0.0.1:8000/v1','APIX_MANAGER_KEY_ABC');
  assert.equal(localWithKey.local,true);
  assert.equal(localWithKey.keyless,false);
  assert.equal(localWithKey.requiresApproval,true);
});

test('地址无法解析或伪装成回环的域名一律按远程处理',()=>{
  assert.equal(isLoopbackBaseUrl('not a url'),false);
  assert.equal(isLoopbackBaseUrl(''),false);
  assert.equal(isLoopbackBaseUrl('http://127.0.0.1.evil.com/v1'),false);
  assert.equal(isLoopbackBaseUrl('http://localhost.evil.com/v1'),false);
  assert.equal(connectionTestGate('not a url','').requiresApproval,true);
});
