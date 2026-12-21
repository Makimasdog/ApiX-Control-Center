/**
 * tui-git.test.mjs - 终端 /git 交互管理测试
 *
 * 隔离条件：
 *   - 使用 startDeliveryFixture 在临时目录创建独立数据目录与隔离本地 Git 仓库
 *   - 不触达任何真实远端，不向模型发送任何 Git 命令或差异
 *   - 覆盖：/help 与补全、真实隔离仓库全流程（status/diff/stage/unstage/commit确认/log/branch）、
 *          只读权限限制、严格所有者鉴权不绕过、ANSI 输出转义与防陈旧提交核对。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {rm, writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {PassThrough} from 'node:stream';
import {stripVTControlCharacters} from 'node:util';
import {git} from '../src/projects/git.mjs';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {createApp} from '../src/tui/app.mjs';
import {openEditor} from '../src/tui/editor.mjs';
import {HELP} from '../src/tui/commands.mjs';
import {GIT_SUBCOMMANDS} from '../src/tui/git-panel.mjs';

const MAIN=resolve('src/tui/main.mjs');
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
const plainOf=text=>stripVTControlCharacters(text);

function spawnTui({cwd,port,env={}}){
  const child=spawn(process.execPath,[MAIN,'--port',String(port)],{
    cwd,env:{...process.env,...env},windowsHide:true,stdio:['pipe','pipe','pipe'],
  });
  let stdout='',stderr='',exited=false;
  const finished=new Promise(done=>{
    child.on('close',code=>{exited=true;done(code);});
    child.on('error',error=>{exited=true;done(`spawn 失败：${error.message}`);});
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data',d=>{stdout+=d;});
  child.stderr.on('data',d=>{stderr+=d;});
  return {
    child,
    get plain(){return plainOf(stdout);},
    get stderr(){return stderr;},
    send(line){child.stdin.write(`${line}\n`);},
    finished,
    async waitFor(pattern,timeoutMs=15000){
      const deadline=Date.now()+timeoutMs;
      while(Date.now()<deadline){
        const text=plainOf(stdout);
        if(typeof pattern==='string'?text.includes(pattern):pattern.test(text))return text;
        if(exited)break;
        await sleep(40);
      }
      throw new Error(`等待输出 ${pattern} 超时\n--- stdout ---\n${plainOf(stdout)}\n--- stderr ---\n${stderr}`);
    },
    async dispose(){
      if(exited)return;
      child.stdin.end();
      const timer=setTimeout(()=>child.kill(),5000);
      await finished;
      clearTimeout(timer);
    },
  };
}

test('/git 帮助与编辑器子命令补全',async t=>{
  assert.ok(HELP.some(([syntax])=>syntax.startsWith('/git')));
  const commands=HELP.map(([syntax,description])=>{
    const name=syntax.split(' ')[0];
    return name==='/git'?{name,description,subcommands:GIT_SUBCOMMANDS}:{name,description};
  });
  const input=new PassThrough(),out=new PassThrough();
  out.rows=16;out.columns=60;
  const editor=openEditor({input,out,paint:(_,s)=>s,commands});
  t.after(editor.close);
  editor.draw();
  input.write('/g\t s\t\r');
  assert.equal(await editor.result,'/git status');
});

test('输出转义与提交核对防陈旧及不向模型发送内容',async()=>{
  const lines=[],sentToModel=[];
  let commitCalls=0;
  const status={
    isRepo:true,canWrite:true,branch:'main\x1b[31m',head:'1234567890abcdef',dirty:true,stateToken:'tok-1',
    conflicts:[],staged:[{path:'a\x1b[31mb.txt',status:'M'}],changes:[],untracked:[],truncated:false,branches:[],
  };
  const client={
    safe:v=>v,
    projects:async()=>[{id:'p1',name:'测试',path:process.cwd()}],
    createSession:async()=>({id:'s1',project_id:'p1',events:[],status:'idle'}),
    session:async()=>({id:'s1',project_id:'p1',events:[],status:'idle'}),
    conversationModel:async()=>({settings:{model:'fixture'}}),
    sendMessage:async()=>{sentToModel.push(true);return {id:'s1',project_id:'p1',events:[],status:'idle'};},
    gitStatus:async()=>status,
    gitDiff:async()=>({path:'a\x1b[31mb.txt',scope:'staged',binary:false,truncated:false,diff:'@@ -1 +1 @@\n+\x1b[31mhello\x1b]0;evil\x07'}),
    gitCommit:async()=>{commitCalls++;throw new Error('暂存区或当前分支已发生变化，请刷新确认后再提交');},
  };
  const input=['/git diff --staged a.txt','/git commit 测试提交','/exit'];
  let chooseCalls=0;
  const ui={
    interactive:true,
    header:()=>{},
    line:(_,text)=>lines.push(text),
    ask:async()=>input.shift()??null,
    choose:async(title)=>{
      chooseCalls++;
      assert.match(title,/确认提交/);
      return 1;
    },
  };
  await createApp({client,ui}).start();
  assert.equal(sentToModel.length,0);
  assert.equal(chooseCalls,1);
  assert.equal(commitCalls,1);
  assert.ok(lines.some(s=>s.includes('hello')&&!s.includes('\x1b[')));
  assert.ok(lines.some(s=>s.includes('提交核对')&&s.includes('测试提交')));
  assert.ok(lines.some(s=>s.includes('暂存区或当前分支已发生变化')));
});

test('真实隔离仓库端到端：status/diff/stage/unstage/commit确认/log/branch 与权限及鉴权边界',async t=>{
  const h=await startDeliveryFixture({startupMs:30000,serverEnv:{APIX_OWNER_TOKEN_REQUIRED:'0'}});
  let tui;
  t.after(async()=>{await tui?.dispose();await h.close();});

  const port=Number(new URL(h.origin).port);
  const dataDir=join(h.dir,'data');
  // 严格所有者鉴权不绕过：未携带所有者令牌的请求必须被拦截（401）
  const unauthRes=await fetch(`${h.origin}/api/projects/${h.projectId}/git/status`,{headers:{Connection:'close'}});
  await unauthRes.text();
  assert.equal(unauthRes.status,401);

  // 在隔离项目目录初始化本地 Git 仓库（无任何真实远端）
  await git(h.project,['init','-b','main']);
  await git(h.project,['config','user.name','TUI Tester']);
  await git(h.project,['config','user.email','tui@example.org']);
  await git(h.project,['add','--','src/add.cjs']);
  await git(h.project,['commit','-m','初始提交']);

  await writeFile(join(h.project,'src','add.cjs'),'module.exports = (a, b) => a + b + 2;\n','utf8');
  await writeFile(join(h.project,'note.txt'),'第一行\n第二行\n','utf8');

  const env={APIX_DATA_DIR:dataDir};
  tui=spawnTui({cwd:h.project,port,env});

  await tui.waitFor('项目 P11 交付审阅演示');

  tui.send('/help');
  await tui.waitFor('/git [子命令]');

  tui.send('/git status');
  await tui.waitFor('未暂存变更（1）');
  await tui.waitFor('未跟踪文件（2）');

  tui.send('/git diff src/add.cjs');
  await tui.waitFor('+module.exports = (a, b) => a + b + 2;');

  tui.send('/git diff --untracked note.txt');
  await tui.waitFor('+第一行');

  tui.send('/git stage note.txt src/add.cjs');
  await tui.waitFor('已暂存 2 个文件');

  tui.send('/git unstage note.txt');
  await tui.waitFor('已取消暂存 1 个文件');

  // 提交确认：先取消，确认不会产生新提交
  tui.send('/git commit 第一次功能提交');
  await tui.waitFor('确认提交以上已暂存变更？');
  tui.send('1');
  await tui.waitFor('已取消提交');

  // 再次提交并确认（等待第二次确认菜单出现后再发送选择）
  tui.send('/git commit 第一次功能提交');
  await tui.waitFor(/2\. 确认提交[\s\S]*2\. 确认提交/);
  tui.send('2');
  await tui.waitFor('提交成功：第一次功能提交');

  tui.send('/git log 5');
  await tui.waitFor(/最近 \d+ 条提交：[\s\S]*第一次功能提交/);

  // 定点移除夹具自建的未跟踪文件后测试分支创建与切换，不使用 git clean
  await rm(join(h.project,'note.txt'));
  await rm(join(h.project,'check.cjs'));
  tui.send('/git branch create feat/tui-check');
  await tui.waitFor('已创建并切换到分支 feat/tui-check');

  tui.send('/git branch switch main');
  await tui.waitFor('已切换到分支 main');

  // 权限限制：将项目权限降为 read_only，验证只读可用、写入被拒绝
  await h.request('/api/permissions',{projectId:h.projectId,subject:'apix',mode:'read_only',version:1});

  await writeFile(join(h.project,'src','add.cjs'),'module.exports = (a, b) => a + b + 3;\n','utf8');
  tui.send('/git status');
  await tui.waitFor('只读（需授予 full_access 才可暂存/提交/切分支）');

  tui.send('/git stage src/add.cjs');
  await tui.waitFor('当前项目未授予完全访问权限（full_access），无法执行暂存');

  tui.send('/git branch create blocked-branch');
  await tui.waitFor('当前项目未授予完全访问权限（full_access），无法执行分支操作');

  tui.send('/exit');
  const code=await Promise.race([tui.finished,sleep(6000).then(()=>{throw new Error(`等待退出超时\n--- stdout ---\n${tui.plain}\n--- stderr ---\n${tui.stderr}`);})]);
  assert.equal(code,0);
  assert.equal(h.calls.length,0);
});
