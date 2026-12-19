/**
 * 终端全屏会话管理（/sessions）测试
 *
 * 隔离条件：
 *   - 不连接任何真实服务：client 夹具按既有 chat-history 契约实现
 *     （GET /api/chat-history?projectId&view、POST /api/chat-history/assistant/{id}，带版本乐观锁与运行中拒绝）
 *   - APIX_DATA_DIR 指向 mkdtemp 创建的临时目录，本地偏好文件不落到真实数据目录
 *   - 终端用 PassThrough 模拟，验证按键、整帧渲染，以及退出备用屏之后才回显 openSession 的顺序
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import {manageSessions,renderSessionPanel} from '../src/tui/session-panel.mjs';
import {cells} from '../src/tui/layout.mjs';

const plainOf=text=>stripVTControlCharacters(text);

/** tempDataDir - 只创建并清理系统临时目录下的数据目录 */
async function tempDataDir(t){
  const dir=await mkdtemp(join(tmpdir(),'apix-tui-sessions-'));
  t.after(async()=>{
    assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep),'只清理临时目录');
    await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  });
  return dir;
}

/** historyFixture - 复刻 chat-history 契约的内存夹具：三个分组、版本乐观锁、运行中拒绝归档或删除 */
function historyFixture(rows){
  const sessions=rows.map((row,index)=>({project_id:'p1',kind:'assistant',version:1,title:row.id,
    status:'completed',pendingKind:null,attentionReason:null,archived_at:null,deleted_at:null,
    updated_at:new Date(Date.now()-(index+1)*60000).toISOString(),...row}));
  const calls=[];
  const inView=(row,view)=>view==='deleted'?Boolean(row.deleted_at)
    :view==='archived'?!row.deleted_at&&Boolean(row.archived_at)
      :!row.deleted_at&&!row.archived_at;
  const client={
    get:async(path,query)=>{
      calls.push({method:'GET',path,query});
      if(path!=='/api/chat-history')throw new Error('未预期的读取：'+path);
      if(!['active','archived','deleted'].includes(query?.view))throw new Error('历史筛选无效');
      return sessions.filter(row=>row.project_id===query.projectId&&inView(row,query.view)).map(row=>({...row}));
    },
    post:async(path,body)=>{
      calls.push({method:'POST',path,body});
      const id=decodeURIComponent(String(path).split('/').pop());
      const row=sessions.find(item=>item.id===id);
      if(!row||!['archive','delete','restore'].includes(body?.action))throw new Error('历史操作无效');
      if(body.version!==row.version)throw new Error('对话已变化，请刷新');
      if(body.action!=='restore'&&['running','waiting_agents','waiting_user'].includes(row.status))
        throw new Error('请先停止或处理该对话的运行、待审批、排队及状态未知任务，再归档或删除');
      if(body.action==='archive')row.archived_at=new Date().toISOString();
      if(body.action==='delete')row.deleted_at=new Date().toISOString();
      if(body.action==='restore'){
        row.archived_at=null;
        row.deleted_at=null;
      }
      row.version+=1;
      return {id,kind:'assistant',action:body.action};
    },
  };
  return {client,calls,rows:sessions};
}

/** contextFixture - 与 createCommands 收到的 context 结构一致的夹具 */
function contextFixture({rows,sessionId='',interactive=true,busy=false,terminal}={}){
  const history=historyFixture(rows);
  const lines=[],opened=[],created=[];
  const state={project:{id:'p1',name:'夹具项目',path:process.cwd()},details:{busy,status:busy?'running':'idle'}};
  if(sessionId)state.sessionId=sessionId;
  const context={
    client:history.client,
    state,
    ui:{interactive},
    busy:()=>Boolean(state.details?.busy),
    createSession:async()=>{
      const id=`new-${String(created.length+1).padStart(4,'0')}`;
      created.push(id);
      state.sessionId=id;
      state.details={busy:false,status:'idle'};
      return {id,project_id:'p1',status:'idle'};
    },
    openSession:async id=>{
      // 真实 openSession 会经 ui 把会话事件写回终端；这里同样写入终端流，用来校验它与退出备用屏的先后。
      terminal?.out?.write(`回显 ${id}\n`);
      opened.push(id);
      state.sessionId=id;
      state.details={busy:false,status:'completed'};
      return {id,project_id:'p1',status:'completed'};
    },
    // 真实 ui.line 直接写终端；这里同样写回终端流，才能校验提示与退出备用屏的先后。
    info:text=>{
      lines.push({role:'info',text});
      terminal?.out?.write(text+'\n');
    },
    problem:text=>{
      lines.push({role:'error',text});
      terminal?.out?.write(text+'\n');
    },
    reason:error=>error.message,
    recover:async()=>{},
    calls:history.calls,
    lines,
    opened,
    created,
    state,
  };
  return context;
}

/** fakeTerminal - 按列宽/行数记录整帧，并按输出内容等待，不依赖固定睡眠 */
function fakeTerminal(columns=100,rows=24){
  const input=new PassThrough(),out=new PassThrough();
  out.columns=columns;
  out.rows=rows;
  let text='';
  out.on('data',chunk=>{
    text+=chunk.toString();
  });
  return {
    input,
    out,
    paint:(_,value)=>value,
    get raw(){return text;},
    get plain(){return plainOf(text);},
    clear(){text='';},
    async until(pattern,timeoutMs=5000){
      const deadline=Date.now()+timeoutMs;
      while(Date.now()<deadline){
        const seen=plainOf(text);
        const hit=typeof pattern==='string'?seen.includes(pattern)
          :typeof pattern==='function'?Boolean(pattern(seen))
            :pattern.test(seen);
        if(hit)return seen;
        await new Promise(done=>setTimeout(done,5));
      }
      throw new Error(`等待 ${pattern} 超时\n--- 屏幕 ---\n${plainOf(text)}`);
    },
  };
}

// 夹具里的会话行：本项目的助手会话 + 已归档、执行中、其他项目、协作会话各一条
const rowsFixture=()=>[
  {id:'s-current-0001',project_id:'p1',kind:'assistant',title:'修复终端会话面板',status:'completed',version:3},
  {id:'s-archived-002',project_id:'p1',kind:'assistant',title:'交付审阅记录',status:'completed',version:2,archived_at:'2026-12-01T10:00:00.000Z'},
  {id:'s-running-003',project_id:'p1',kind:'assistant',title:'正在执行的会话',status:'running',version:5},
  {id:'s-otherproj-04',project_id:'p2',kind:'assistant',title:'其他项目的会话',status:'completed',version:1},
  {id:'s-coord-000005',project_id:'p1',kind:'coordination',title:'协作进度会话',status:'ready',version:1},
];
const activeRows=()=>rowsFixture().filter(row=>row.project_id==='p1'&&row.kind==='assistant'&&!row.archived_at&&!row.deleted_at);

test('整帧渲染：分组、搜索、状态与时间、当前标识与列宽行数不越界',()=>{
  const sessions=activeRows();
  const prefs={alias:{'s-current-0001':'我改的名字'},pinned:{'s-running-003':true}};
  for(const columns of [24,42,66,80,120]){
    for(const rows of [8,12,24,40]){
      const frame=renderSessionPanel({sessions,current:'s-current-0001',prefs,columns,rows});
      const lines=frame.split('\n');
      assert.equal(lines.length,rows,`${columns}x${rows} 行数应为 ${rows}`);
      assert.ok(lines.every(text=>cells(text)<columns),`${columns}x${rows} 越界:\n${frame}`);
      if(columns>=66&&rows>=12){
        assert.match(frame,/活跃/);
        assert.match(frame,/已归档/);
        assert.match(frame,/最近删除/);
        assert.match(frame,/我改的名字/,'别名应替代原标题显示');
        assert.match(frame,/★/,'置顶项应有标记');
        assert.match(frame,/正在执行的会话/);
        assert.match(frame,/●\s+我改的名字/,'当前会话应有 ● 标识');
        assert.match(frame,/执行中 · /,'列表应显示状态与时间');
      }
      if(columns>=80&&rows>=12)assert.match(frame,/#s-runnin/,'详情行显示所选会话的短 ID');
    }
  }
  // 窄屏退化：放不下时仍要成帧，不越界
  for(const columns of [8,16,22]){
    const frame=renderSessionPanel({sessions,current:'s-current-0001',columns,rows:10});
    assert.ok(frame.split('\n').every(text=>cells(text)<=Math.max(columns-1,1)),frame);
  }
});

test('置顶提前、空分组与搜索无果的文案',()=>{
  const sessions=activeRows();
  const pinned=renderSessionPanel({sessions,current:'s-current-0001',prefs:{pinned:{'s-running-003':true}}});
  assert.ok(pinned.split('\n').findIndex(text=>text.includes('正在执行的会话'))<
    pinned.split('\n').findIndex(text=>text.includes('修复终端会话面板')),'置顶会话应排到最前');
  const noCurrent=renderSessionPanel({sessions,current:''});
  assert.doesNotMatch(noCurrent,/●/,'未选择会话时不标当前会话');
  assert.match(renderSessionPanel({sessions:[],columns:80,rows:20},{view:'archived'}),/没有已归档的会话/);
  assert.match(renderSessionPanel({sessions:[],columns:80,rows:20},{view:'deleted'}),/没有最近删除的会话/);
  assert.match(renderSessionPanel({sessions,columns:80,rows:20},{query:'不存在的关键字'}),/无匹配会话/);
  const searching=renderSessionPanel({sessions,columns:80,rows:20},{query:'正在执行'});
  assert.match(searching,/正在执行的会话/);
  assert.doesNotMatch(searching,/修复终端会话面板/,'搜索应过滤掉不匹配的会话');
  const renaming=renderSessionPanel({sessions,current:''},{rename:{id:'s-current-0001',text:'新名字'}});
  assert.match(renaming,/改名 新名字/);
  const confirm=renderSessionPanel({sessions,current:''},{confirm:{id:'s-current-0001',name:'修复终端会话面板'}});
  assert.match(confirm,/确认删除「修复终端会话面板」？/);
});

test('非交互模式只列活跃助手会话，不写任何状态',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const context=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',interactive:false});
  await manageSessions(context,undefined);
  const text=context.lines.map(line=>line.text).join('\n');
  assert.match(text,/本项目活跃会话 2 个/);
  assert.match(text,/● 修复终端会话面板/);
  assert.match(text,/○ 正在执行的会话/);
  assert.doesNotMatch(text,/交付审阅记录/,'非交互列表不含已归档会话');
  assert.doesNotMatch(text,/协作进度会话/,'只列助手会话，不含协作会话');
  assert.doesNotMatch(text,/其他项目的会话/,'只列当前项目会话');
  assert.equal(context.calls.filter(call=>call.query?.view==='archived').length,0);
  assert.equal(context.calls.filter(call=>call.method==='POST').length,0,'非交互模式不写任何会话状态');
});

test('未选择会话（apix --sessions）：不标记当前、不调用 busy()、归档无需新建会话',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const terminal=fakeTerminal();
  const context=contextFixture({rows:rowsFixture(),sessionId:'',terminal});
  let busyCalls=0;
  context.busy=()=>{
    busyCalls++;
    return false;
  };
  const running=manageSessions(context,terminal);
  await terminal.until(/修复终端会话面板/);
  assert.doesNotMatch(terminal.plain,/●/,'没有当前会话时不标当前标识');
  terminal.clear();
  terminal.input.write('\x01');
  await terminal.until(/已归档「修复终端会话面板」/);
  assert.equal(context.created.length,0,'没有当前会话时归档不需要新建会话');
  assert.equal(busyCalls,0,'未选择会话时不得调用 busy()');
  await terminal.until(/会话 1\/1/);
  terminal.clear();
  terminal.input.write('\r');
  await running;
  assert.deepEqual(context.opened,['s-running-003'],'Enter 应打开所选会话');
  assert.match(plainOf(terminal.raw),/已进入会话 s-runnin/);
});

test('切换会话：备用屏先退出，再回显 openSession',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const terminal=fakeTerminal();
  const context=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',terminal});
  const running=manageSessions(context,terminal);
  await terminal.until(/修复终端会话面板/);
  terminal.input.write('\x1b[B\r');
  const value=await running;
  assert.deepEqual(context.opened,['s-running-003'],'↓ 后 Enter 打开第二个会话');
  const screen=terminal.raw;
  const leave=screen.lastIndexOf('\x1b[?1049l');
  const echo=screen.indexOf('回显 s-running-003');
  assert.ok(leave>=0,'应退出备用屏');
  assert.ok(echo>leave,'openSession 的回显必须发生在退出备用屏之后');
  assert.match(plainOf(screen),/已进入会话 s-runnin/);
  assert.equal(terminal.input.listenerCount('keypress'),0,'退出后应摘掉按键监听');
  assert.equal(terminal.out.listenerCount('resize'),0,'退出后应摘掉尺寸监听');
  assert.equal(value,undefined);
});

test('搜索即时过滤、Ctrl+U 清空、Ctrl+C 直接退出面板',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const terminal=fakeTerminal();
  const context=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',terminal});
  const running=manageSessions(context,terminal);
  await terminal.until(/修复终端会话面板/);
  terminal.clear();
  terminal.input.write('正在');
  await terminal.until(text=>text.includes('会话 1/1')&&text.includes('正在执行的会话')&&!text.includes('修复终端会话面板'));
  terminal.input.write('\x15');
  await terminal.until(/修复终端会话面板/);
  terminal.input.write('\x03');
  await running;
  assert.equal(context.opened.length,0,'取消不得打开会话');
  assert.equal(context.calls.filter(call=>call.method==='POST').length,0);
});

test('重命名与置顶只写本机偏好：可持久化、Esc 取消不清掉已有别名',async t=>{
  const dataDir=await tempDataDir(t);
  process.env.APIX_DATA_DIR=dataDir;
  const terminal=fakeTerminal();
  const first=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',terminal});
  const running=manageSessions(first,terminal);
  await terminal.until(/修复终端会话面板/);
  terminal.clear();
  // Ctrl+R 进入改名，Ctrl+U 清空草稿，输入新名字后 Enter 保存
  terminal.input.write('\x12\x15新名字\r');
  await terminal.until(/已改名「新名字」/);
  assert.match(terminal.plain,/仅本机终端记录/);
  assert.equal(first.calls.filter(call=>call.method==='POST').length,0,'改名不得写服务端');
  terminal.clear();
  terminal.input.write('\x14');
  await terminal.until(/已置顶「新名字」/);
  assert.match(terminal.plain,/★\s+新名字/,'置顶后列表应带 ★ 标记');
  assert.equal(first.calls.filter(call=>call.method==='POST').length,0,'置顶不得写服务端');
  terminal.input.write('\x03');
  await running;
  const saved=JSON.parse(await readFile(join(dataDir,'tui-sessions.json'),'utf8'));
  assert.deepEqual(saved.p1,{alias:{'s-current-0001':'新名字'},pinned:{'s-current-0001':true}});

  // 重新打开面板：别名与置顶仍然生效；Esc 取消改名保留已有别名
  const again=fakeTerminal();
  const second=contextFixture({rows:rowsFixture(),sessionId:'',terminal:again});
  const rerun=manageSessions(second,again);
  await again.until(text=>text.includes('新名字')&&text.includes('★'));
  again.input.write('\x12\x15');
  again.until(/改名/);
  again.input.write('\x1b');
  await again.until(/已取消改名/);
  again.input.write('\x03');
  await rerun;
  const kept=JSON.parse(await readFile(join(dataDir,'tui-sessions.json'),'utf8'));
  assert.equal(kept.p1.alias['s-current-0001'],'新名字','取消改名不得清掉已有别名');
});

test('归档当前会话先新建会话接走终端，已归档分组只能恢复后再打开',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const terminal=fakeTerminal();
  const context=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',terminal});
  const running=manageSessions(context,terminal);
  await terminal.until(/修复终端会话面板/);
  terminal.clear();
  terminal.input.write('\x01');
  await terminal.until(/已归档「修复终端会话面板」/);
  assert.equal(context.created.length,1,'当前会话离开活跃列表前应先新建会话接走终端');
  assert.match(terminal.plain,/已新建会话 #new-000/);
  assert.equal(context.state.sessionId,'new-0001');
  const archived=context.calls.filter(call=>call.method==='POST');
  assert.equal(archived.length,1);
  assert.equal(archived[0].path,'/api/chat-history/assistant/s-current-0001');
  assert.deepEqual(archived[0].body,{action:'archive',version:3});
  await terminal.until(/会话 1\/1/);

  // 切到已归档分组：只剩助手会话，且不能直接打开
  terminal.clear();
  terminal.input.write('\x1b[C');
  await terminal.until(text=>text.includes('交付审阅记录')&&text.includes('修复终端会话面板'));
  assert.ok(context.calls.some(call=>call.query?.view==='archived'),'切换分组应重新读取该分组');
  const archivedScreen=terminal.plain;
  assert.doesNotMatch(archivedScreen,/协作进度会话/,'已归档分组不含协作会话');
  assert.doesNotMatch(archivedScreen,/其他项目的会话/,'已归档分组不含其他项目的会话');
  terminal.input.write('\r');
  await terminal.until(/要先恢复才能打开/);
  assert.equal(context.opened.length,0,'已归档会话不得直接打开');
  terminal.clear();
  terminal.input.write('\x01');
  await terminal.until(/已恢复「修复终端会话面板」/);
  assert.equal(context.calls.filter(call=>call.body?.action==='restore').length,1);
  terminal.input.write('\x03');
  await running;
});

test('软删除需二次确认，取消不发请求，最近删除只能恢复不能永久删除',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const terminal=fakeTerminal();
  const context=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',terminal});
  const running=manageSessions(context,terminal);
  await terminal.until(/修复终端会话面板/);
  terminal.clear();
  terminal.input.write('\x04');
  await terminal.until(/确认删除「修复终端会话面板」/);
  assert.match(terminal.plain,/原始证据保留/);
  terminal.input.write('n');
  await terminal.until(/已取消删除/);
  assert.equal(context.calls.filter(call=>call.method==='POST').length,0,'取消后不得提交删除');
  assert.equal(context.created.length,0,'取消后不得新建会话');

  terminal.clear();
  terminal.input.write('\x04');
  await terminal.until(/确认删除/);
  terminal.input.write('y');
  await terminal.until(/已移到最近删除「修复终端会话面板」/);
  assert.equal(context.created.length,1,'删除当前会话前同样要先新建会话');
  const deleted=context.calls.filter(call=>call.body?.action==='delete');
  assert.equal(deleted.length,1);
  assert.equal(deleted[0].path,'/api/chat-history/assistant/s-current-0001');

  // 最近删除分组：不提供永久删除，只能恢复
  terminal.clear();
  terminal.input.write('\x1b[C\x1b[C');
  await terminal.until(/#s-curren/);
  terminal.clear();
  terminal.input.write('\x04');
  await terminal.until(/只能恢复，终端不提供永久删除/);
  assert.equal(context.calls.filter(call=>call.body?.action==='delete').length,1,'最近删除分组不得再发删除');
  assert.ok(context.calls.every(call=>!['purge','destroy','remove'].includes(call.body?.action)),'不得出现永久删除动作');
  terminal.clear();
  terminal.input.write('\x01');
  await terminal.until(/已恢复「修复终端会话面板」/);
  assert.equal(context.calls.filter(call=>call.body?.action==='restore').length,1);
  terminal.input.write('\x03');
  await running;
});

test('运行中保护：执行中的会话与正在执行的当前会话都不能归档或删除',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const terminal=fakeTerminal();
  const context=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',terminal});
  const running=manageSessions(context,terminal);
  await terminal.until(/修复终端会话面板/);
  terminal.input.write('\x1b[B');
  await terminal.until(/#s-runnin/);
  terminal.clear();
  terminal.input.write('\x01');
  await terminal.until(/正在执行，请先在对应终端停止本轮/);
  terminal.input.write('\x04');
  await terminal.until(/正在执行，请先在对应终端停止本轮/);
  assert.equal(context.calls.filter(call=>call.method==='POST').length,0);
  terminal.input.write('\x03');
  await running;

  // 当前会话自己正在执行：归档同样被拦下，且不新建会话
  const second=fakeTerminal();
  const busy=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',busy:true,terminal:second});
  const rerun=manageSessions(busy,second);
  await second.until(/修复终端会话面板/);
  second.clear();
  second.input.write('\x01');
  await second.until(/当前会话正在执行，先停止本轮再归档或删除/);
  assert.equal(busy.created.length,0,'被拦下时不得新建会话');
  assert.equal(busy.calls.filter(call=>call.method==='POST').length,0);
  second.input.write('\x03');
  await rerun;
});

test('会话列表读取失败时在面板内报错并可退出，不写出备用屏以外的副作用',async t=>{
  process.env.APIX_DATA_DIR=await tempDataDir(t);
  const terminal=fakeTerminal();
  const context=contextFixture({rows:rowsFixture(),sessionId:'s-current-0001',terminal});
  context.client.get=async()=>{
    throw new Error('ApiX 服务返回 HTTP 500');
  };
  const running=manageSessions(context,terminal);
  await terminal.until(/会话列表读取失败：ApiX 服务返回 HTTP 500/);
  terminal.input.write('\x03');
  await running;
  assert.equal(context.opened.length,0);
  assert.equal(context.created.length,0);
  assert.match(terminal.raw,/\x1b\[\?1049l/,'退出时仍要还原备用屏');
});
