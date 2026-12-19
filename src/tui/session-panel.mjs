/**
 * session-panel.mjs - /sessions 全屏会话管理面板（OMP 风格）
 *
 * 所属层级：终端界面（TUI）
 * 核心功能：
 *   1. 列表：当前项目的助手会话，按活跃 / 已归档 / 最近删除三个分组浏览
 *   2. 检索：即时搜索标题、别名、短 ID 与状态；行内显示状态、更新时间与当前会话标识
 *   3. 操作：切换、重命名、置顶、归档 / 恢复、软删除（需二次确认，不提供永久删除）
 *   4. 非交互模式降级为逐行列出活跃会话
 *
 * 依赖关系：
 *   - 被 src/tui/commands.mjs 的 /sessions 调用，context 与 createCommands 收到的一致
 *   - 读写全部走既有 chat-history 接口：GET /api/chat-history、POST /api/chat-history/assistant/{id}
 *   - 别名与置顶没有服务端字段，由 src/tui/session-prefs.mjs 记在本机终端
 *   - 依赖 src/tui/layout.mjs 的列宽与截断工具
 *
 * 约束：state.sessionId 可以为空（apix --sessions 直接进面板时只有 state.project），
 * 因此不假设存在当前会话，也不在未选择会话时调用 context.busy()。
 */
import {emitKeypressEvents} from 'node:readline';
import {cells,fit,label,safe} from './layout.mjs';
import {readPanel} from './reader.mjs';
import {sessionPrefs} from './session-prefs.mjs';

const plain=(_,text)=>text;
const clean=text=>safe(text).replace(/\s+/gu,' ');
const pad=(text,width)=>text+' '.repeat(Math.max(0,width-cells(text)));
const start=(pos,count,height)=>Math.max(0,Math.min(pos-Math.floor(height/2),count-height));
const segmenter=new Intl.Segmenter('zh',{granularity:'grapheme'});

const VIEWS=[['active','活跃'],['archived','已归档'],['deleted','最近删除']];
const EMPTY={active:'本项目还没有会话',archived:'没有已归档的会话',deleted:'没有最近删除的会话'};
const ATTENTION={restart:'已中断 · 服务重启',approval:'等待批准',check_failed:'检查失败'};
const DONE={archive:'已归档',restore:'已恢复',delete:'已移到最近删除'};
const ACTIVE_STATUS=['running','waiting_agents'];
const NAME_LIMIT=60;

const note=error=>String(error?.message??error);
const viewLabel=view=>VIEWS.find(([value])=>value===view)?.[1]??'活跃';
const nameOf=(row,prefs)=>clean(prefs?.alias?.[row.id]??row?.title??'')||'未命名会话';

/** statusText - 列表里的状态文案，attention 与待批准给出具体原因 */
function statusText(row){
  if(row?.status==='attention')return ATTENTION[row.attentionReason]??label('attention');
  if(row?.status==='waiting_user'&&row.pendingKind==='approval')return '等待批准';
  return label(row?.status??'idle');
}

/** when - 把 updated_at 这类时间戳压成列表可读的相对时间 */
function when(iso,now=Date.now()){
  const at=Date.parse(iso??'');
  if(!Number.isFinite(at))return '';
  const diff=now-at;
  if(diff<60000)return '刚刚';
  if(diff<3600000)return `${Math.floor(diff/60000)} 分钟前`;
  const day=new Date(at);
  const hhmm=`${String(day.getHours()).padStart(2,'0')}:${String(day.getMinutes()).padStart(2,'0')}`;
  const sameDay=(a,b)=>a.getFullYear()===b.getFullYear()&&a.getMonth()===b.getMonth()&&a.getDate()===b.getDate();
  if(sameDay(day,new Date(now)))return `今天 ${hhmm}`;
  const yesterday=new Date(now);
  yesterday.setDate(yesterday.getDate()-1);
  if(sameDay(day,yesterday))return `昨天 ${hhmm}`;
  if(diff<604800000)return `${Math.floor(diff/86400000)} 天前`;
  return `${String(day.getMonth()+1).padStart(2,'0')}-${String(day.getDate()).padStart(2,'0')}`;
}

// 输入框超宽时保留尾部，否则看不见刚敲的字。
function clamp(text,n){
  if(n<=0)return '';
  const value=safe(text).replace(/[\r\n\t]/g,' ');
  if(cells(value)<=n)return value;
  const parts=[...segmenter.segment(value)].map(item=>item.segment);
  let out='',width=1;
  for(let i=parts.length-1;i>=0;i--){
    const size=cells(parts[i]);
    if(width+size>n)break;
    out=parts[i]+out;
    width+=size;
  }
  return '…'+out;
}

// 置顶按偏好提前，其余保持服务端按更新时间倒序的顺序。
function filtered(sessions,prefs,query){
  const pinned=[],rest=[];
  for(const row of sessions??[])(prefs?.pinned?.[row.id]?pinned:rest).push(row);
  const list=[...pinned,...rest];
  const needle=String(query??'').trim().toLowerCase();
  if(!needle)return list;
  return list.filter(row=>[nameOf(row,prefs),row.title,row.id,statusText(row)].some(text=>String(text??'').toLowerCase().includes(needle)));
}

function tabs(view,width,paint){
  let text='';
  for(const [value,textOf] of VIEWS){
    const part=value===view?paint('1;7',`[${textOf}]`):textOf;
    const next=(text?' › ':'')+part;
    if(cells(text+next)>width)break;
    text+=next;
  }
  return text;
}

function inputRow(s,right,paint){
  if(s.rename){
    const prefix=paint('1;33','改名 ');
    return prefix+clamp(s.rename.text,Math.max(1,right-cells(prefix)-1))+'▏';
  }
  const prefix=paint('1;36',' / ');
  const room=Math.max(1,right-cells(prefix)-1);
  return prefix+(s.query?clamp(s.query,room):paint('90',clamp('输入即搜索',room)))+'▏';
}

function hints(view,w,rows,s){
  if(s.confirm)return ['y 确认删除  ·  其他键取消'];
  if(s.rename)return ['Enter 保存  Esc 取消改名  Ctrl+U 清空  Backspace 删除'];
  const nav='↑↓ 选择  ←→ 分组  Ctrl+O 预览  Enter 切换  Esc 关闭';
  const acts=`Ctrl+R 改名  Ctrl+T 置顶  Ctrl+A ${view==='active'?'归档':'恢复'}${view==='deleted'?'':'  Ctrl+D 删除'}`;
  if(cells(nav+acts)+3<=w)return [nav+'   '+acts];
  if(w>=Math.max(cells(nav),cells(acts)))return [nav,acts];
  if(rows<10)return ['↑↓ 选择  Enter 切换  Esc 关闭'];
  return ['↑↓ 选择 ←→ 分组 Enter 切换 Esc 关闭','Ctrl+O 预览 Ctrl+R 改名 Ctrl+T 置顶','Ctrl+A 归档/恢复 Ctrl+D 删除'];
}

function detailRow({item,notice,error,confirm,prefs,now,right,paint,accent}){
  if(confirm)return paint('1;33',fit(` 确认删除「${confirm.name}」？原始证据保留，可随时恢复 · y 确认，其他键取消`,right-1));
  if(notice)return paint(error?'1;31':'1;36',fit(` ${notice}`,right-1));
  if(!item)return '';
  const parts=[`#${item.id.slice(0,8)}`,statusText(item),when(item.updated_at,now)];
  if(prefs?.alias?.[item.id])parts.push(`原标题 ${clean(item.title??'')}`);
  if(item.archived_at)parts.push(`归档于 ${when(item.archived_at,now)}`);
  if(item.deleted_at)parts.push(`删除于 ${when(item.deleted_at,now)}`);
  return accent(fit(` ${parts.filter(Boolean).join(' · ')}`,right-1));
}

/**
 * renderSessionPanel - 画出整屏会话面板，纯函数，交互与测试共用同一帧
 * @param props - sessions 会话行、current 当前会话 ID（可为空）、prefs 本地偏好、columns/rows 终端尺寸、paint 着色器、now 时钟
 * @param s - view 分组、query 搜索词、focus 高亮会话 ID、notice 提示、error 提示是否为错误、rename 改名草稿、confirm 待确认删除项
 */
export function renderSessionPanel(props,s={}){
  const {sessions=[],current='',prefs,columns=100,rows=24,paint=plain,now=Date.now()}=props??{};
  const w=Math.max(1,columns-1);
  if(w<22||rows<7)return fit('Esc 关闭 · 请放大终端',w);
  const right=w-2;
  const view=VIEWS.some(([value])=>value===s.view)?s.view:'active';
  const accent=text=>paint('1;36',text),line=text=>paint('36',text);
  const list=filtered(sessions,prefs,s.query);
  const at=Math.max(0,list.findIndex(row=>row.id===s.focus));
  const item=list[at]??null;
  const heading=`会话 ${list.length?at+1:0}/${list.length} · ${viewLabel(view)}`;
  const hintLines=hints(view,w,rows,s);
  const height=rows-hintLines.length-2;
  const tail=height>=6?1:0;
  const visible=Math.max(0,height-2-tail);
  const offset=start(at,list.length,visible);
  const edge=line('│');
  const body=[' '+tabs(view,right-2,paint),inputRow(s,right,paint)];
  for(let j=0;j<visible;j++){
    const row=list[offset+j];
    if(!row){
      body.push(j?'':` ${paint('90',fit(list.length||sessions.length?'无匹配会话':EMPTY[view],right-3))}`);
      continue;
    }
    const selected=offset+j===at;
    const isCurrent=row.id===current;
    const mark=(selected?'› ':'  ')+(isCurrent?'●':' ')+(prefs?.pinned?.[row.id]?'★':' ');
    const info=right>=34?`${statusText(row)} · ${when(row.updated_at,now)}`:right>=26?statusText(row):'';
    const side=info?` ${info}`:'';
    const text=mark+' '+fit(nameOf(row,prefs),Math.max(1,right-cells(mark)-cells(side)-1))+side;
    const bar=list.length>visible&&j===Math.round(at*(visible-1)/(list.length-1))?'█':' ';
    body.push((selected?paint('1;7',pad(text,right-1)):isCurrent?accent(text):text)+line(bar));
  }
  if(tail)body.push(detailRow({item,notice:s.notice??'',error:Boolean(s.error),confirm:s.confirm,prefs,now,right,paint,accent}));
  const title=(text,n)=>{const name=fit(` ${text} `,n);return accent(name)+line('─'.repeat(n-cells(name)));};
  return [line('╭')+title(heading,right)+line('╮'),
    ...body.map(text=>edge+pad(text,right)+edge),
    line('╰'+'─'.repeat(right)+'╯'),
    ...hintLines.map(text=>accent(fit(text,w)))].join('\n');
}

/** loadSessions - 读一个分组的会话行，只保留当前项目的助手会话 */
async function loadSessions(client,projectId,view){
  const rows=await client.get('/api/chat-history',{projectId,view});
  return (Array.isArray(rows)?rows:[]).filter(row=>row?.kind==='assistant'&&row.project_id===projectId);
}

async function listActive(context,projectId,prefs){
  const {state}=context;
  let rows;
  try{rows=await loadSessions(context.client,projectId,'active');}
  catch(error){return context.problem(`会话列表读取失败：${note(error)}`);}
  const current=state.sessionId??'';
  if(!rows.length)return context.info('本项目还没有会话');
  context.info(`本项目活跃会话 ${rows.length} 个`);
  rows.forEach((row,index)=>{
    const detail=`${nameOf(row,prefs)} · ${statusText(row)} · ${when(row.updated_at)} · #${row.id.slice(0,8)}`;
    context.info(`${String(index+1).padStart(2)}. ${row.id===current?'●':'○'} ${detail}`);
  });
  context.info('非交互模式只列出活跃会话；交互终端中可打开会话面板切换、归档与恢复。');
}

/** pickSessions - 备用屏内的交互循环，返回 {open:会话ID} 或 null */
async function pickSessions(context,terminal,store){
  const {client,state}=context;
  const {input,out}=terminal;
  const projectId=state.project.id;
  const paint=typeof terminal.paint==='function'?terminal.paint:plain;
  const currentId=()=>state.sessionId??'';
  const s={view:'active',query:'',focus:'',notice:'',error:false,rename:null,confirm:null,rows:[],locked:false};
  let generation=0,closed=false;

  const props=()=>({sessions:s.rows,current:currentId(),prefs:store.prefs,columns:out.columns??80,rows:out.rows??24,paint,now:Date.now()});
  const draw=()=>{
    if(closed||s.preview)return;
    out.write('\x1b[H'+renderSessionPanel(props(),s).replaceAll('\n','\x1b[K\r\n')+'\x1b[J');
  };
  const notice=(text,error=false)=>{s.notice=text;s.error=error;draw();};

  function selection(){
    const rows=filtered(s.rows,store.prefs,s.query);
    if(!rows.length)return {rows,index:0,item:null};
    let index=rows.findIndex(row=>row.id===s.focus);
    if(index<0)index=0;
    s.focus=rows[index].id;
    return {rows,index,item:rows[index]};
  }

  async function refresh(){
    const ticket=++generation;
    try{
      const rows=await loadSessions(client,projectId,s.view);
      if(ticket!==generation||closed)return;
      s.rows=rows;
    }catch(error){
      if(ticket!==generation||closed)return;
      s.rows=[];
      s.notice=`会话列表读取失败：${note(error)}`;
      s.error=true;
    }
  }

  const chars=(text,k)=>!text||k?.meta?'':text.replace(/\p{Cc}/gu,'');

  function move(delta){
    const {rows,index}=selection();
    if(!rows.length)return draw();
    s.focus=rows[(index+delta+rows.length)%rows.length].id;
    s.notice='';
    s.error=false;
    draw();
  }

  function switchView(step){
    const at=Math.max(0,VIEWS.findIndex(([value])=>value===s.view));
    const next=(at+step+VIEWS.length)%VIEWS.length;
    if(VIEWS[next][0]===s.view)return;
    Object.assign(s,{view:VIEWS[next][0],query:'',focus:'',rows:[],notice:'',error:false,rename:null,confirm:null});
    draw();
    void refresh().then(draw);
  }

  function open(){
    const {item}=selection();
    if(!item)return;
    if(s.view!=='active')return notice(`${viewLabel(s.view)}的会话要先恢复才能打开`);
    if(currentId()&&item.id===currentId())return notice('这已经是当前会话');
    finish({open:item.id});
  }

  async function preview(){
    const {item}=selection();
    if(!item)return;
    s.locked=true;
    notice('正在读取最近对话…');
    try{
      const data=await client.session(item.id);
      if(closed)return;
      if(data.id!==item.id||data.project_id!==projectId)throw Error('会话与当前项目不匹配');
      const messages=data.events.filter(e=>['message','answer'].includes(e.kind)).slice(-6);
      const text=messages.map(e=>(e.kind==='message'?'❯ 你':'◆ ApiX')+'\n'+String(e.body?.content??'').slice(0,2400)).join('\n\n');
      s.preview=true;
      await readPanel(terminal,{nested:true,title:client.safe('最近对话 · '+nameOf(item,store.prefs)),text:client.safe(text||'暂无对话内容')});
      s.notice='';
    }catch(error){notice(note(error),true);}
    finally{s.locked=false;s.preview=false;draw();}
  }

  function startRename(){
    const {item}=selection();
    if(!item)return;
    s.rename={id:item.id,text:nameOf(item,store.prefs)};
    s.notice='';
    s.error=false;
    draw();
  }

  function commitRename(){
    const {id,text}=s.rename;
    s.rename=null;
    const original=clean(s.rows.find(row=>row.id===id)?.title??'');
    const name=String(text??'').trim().replace(/\s+/gu,' ');
    if(!name||name===original)delete store.prefs.alias[id];
    else store.prefs.alias[id]=name;
    const saved=store.save();
    s.focus=id;
    s.notice=saved?`已改名「${name||original||'未命名会话'}」· 仅本机终端记录`:'改名未保存：数据目录不可写';
    s.error=!saved;
    draw();
  }

  function renameKey(text,k){
    const {name,ctrl}=k;
    if(name==='escape'||ctrl&&name==='c'){
      s.rename=null;
      return notice('已取消改名');
    }
    if(name==='return'||name==='enter')return commitRename();
    if(ctrl&&name==='u'){
      s.rename.text='';
      return draw();
    }
    if(name==='backspace'){
      s.rename.text=Array.from(s.rename.text).slice(0,-1).join('');
      return draw();
    }
    const typed=chars(text,k);
    if(typed&&cells(s.rename.text+typed)<=NAME_LIMIT)s.rename.text+=typed;
    draw();
  }

  function togglePin(){
    const {item}=selection();
    if(!item)return;
    const on=!store.prefs.pinned[item.id];
    if(on)store.prefs.pinned[item.id]=true;
    else delete store.prefs.pinned[item.id];
    const saved=store.save();
    s.focus=item.id;
    s.notice=`${on?'已置顶':'已取消置顶'}「${nameOf(item,store.prefs)}」${saved?'· 仅本机终端记录':'· 保存失败'}`;
    s.error=!saved;
    draw();
  }

  // 归档、恢复与软删除共用一条通路：先本地拦住运行中的会话，再按 chat-history 的版本号提交。
  async function change(action){
    const {rows,index,item}=selection();
    if(!item)return;
    const name=nameOf(item,store.prefs);
    if(action==='delete'&&s.view==='deleted')return notice('已删除的会话只能恢复，终端不提供永久删除',true);
    if(action!=='restore'&&ACTIVE_STATUS.includes(item.status))return notice(`「${name}」正在执行，请先在对应终端停止本轮`,true);
    if(action!=='restore'&&currentId()&&item.id===currentId()&&typeof context.busy==='function'&&context.busy())
      return notice('当前会话正在执行，先停止本轮再归档或删除',true);
    const neighbor=rows[index+1]??rows[index-1]??null;
    s.locked=true;
    s.confirm=null;
    s.notice='正在处理…';
    s.error=false;
    draw();
    let created='';
    try{
      // 当前会话即将离开活跃列表：先新建会话接走终端，不停在一个已归档或已删除的会话上。
      if(action!=='restore'&&currentId()&&item.id===currentId())created=(await context.createSession())?.id??'';
      await client.post(`/api/chat-history/assistant/${encodeURIComponent(item.id)}`,{action,version:item.version});
      s.focus=neighbor?.id??'';
      s.notice=`${DONE[action]}「${name}」${created?`，已新建会话 #${created.slice(0,8)} 继续`:''}`;
    }catch(error){
      s.notice=note(error);
      s.error=true;
    }finally{
      s.locked=false;
    }
    await refresh();
    draw();
  }

  function confirmKey(text){
    const pending=s.confirm;
    s.confirm=null;
    if(String(text??'').toLowerCase()==='y')return void change('delete');
    notice(`已取消删除「${pending?.name??''}」`);
  }

  function key(text,k){
    if(!k||closed||s.preview)return;
    if(s.rename)return renameKey(text,k);
    if(s.confirm)return confirmKey(text);
    return dispatch(text,k);
  }

  function dispatch(text,k){
    const {name,ctrl}=k;
    if(name==='escape'||ctrl&&name==='c')return finish(null);
    if(s.locked)return;
    if(ctrl){
      if(name==='o')return void preview();
      if(name==='d')return void requestDelete();
      if(name==='a')return void change(s.view==='active'?'archive':'restore');
      if(name==='r')return startRename();
      if(name==='t')return togglePin();
      if(name==='u'){
        s.query='';
        s.notice='';
        s.error=false;
        return draw();
      }
      if(name==='p')return move(-1);
      if(name==='n')return move(1);
      return;
    }
    if(name==='up')return move(-1);
    if(name==='down')return move(1);
    if(name==='pageup'||name==='pagedown')return move((name==='pageup'?-1:1)*Math.max(1,(out.rows??24)-8));
    if(name==='left'||name==='shifttab')return switchView(-1);
    if(name==='right'||name==='tab')return switchView(1);
    if(name==='return'||name==='enter')return open();
    if(name==='backspace'){
      s.query=Array.from(s.query).slice(0,-1).join('');
      return draw();
    }
    const typed=chars(text,k);
    if(typed){
      s.query+=typed;
      s.notice='';
      s.error=false;
      draw();
    }
  }

  function requestDelete(){
    const {item}=selection();
    if(!item)return;
    if(s.view==='deleted')return notice('已删除的会话只能恢复，终端不提供永久删除',true);
    if(ACTIVE_STATUS.includes(item.status))return notice(`「${nameOf(item,store.prefs)}」正在执行，请先在对应终端停止本轮`,true);
    s.confirm={id:item.id,name:nameOf(item,store.prefs)};
    s.notice='';
    s.error=false;
    draw();
  }

  let finish;
  const result=new Promise(resolve=>{finish=resolve;});
  const cancel=()=>finish(null);
  try{
    out.write('\x1b[?1049h\x1b[?25l');
    emitKeypressEvents(input);
    input.on('keypress',key);
    input.once('end',cancel);
    out.on('resize',draw);
    input.resume();
    await refresh();
    draw();
    return await result;
  }finally{
    closed=true;
    input.off('keypress',key);
    input.off('end',cancel);
    out.off('resize',draw);
    input.pause();
    out.write('\x1b[0m\x1b[?25h\x1b[?1049l');
  }
}

/**
 * manageSessions - /sessions 入口
 * @param context - 与 createCommands 相同的上下文：client、state、ui、openSession、createSession、busy 等
 * @param terminal - 原始终端 {input,out,paint}；非交互模式可以不传
 */
export async function manageSessions(context,terminal){
  const {state}=context;
  const projectId=state?.project?.id;
  if(!projectId)return context.info('还没有选择项目，无法列出会话');
  const store=sessionPrefs(projectId);
  if(!context.ui?.interactive||typeof terminal?.input?.on!=='function'||typeof terminal?.out?.write!=='function')
    return listActive(context,projectId,store.prefs);
  const choice=await pickSessions(context,terminal,store);
  if(!choice?.open)return;
  // 备用屏已在 pickSessions 里退出，这里 openSession 的回显才会留在主屏幕上。
  const opened=await context.openSession(choice.open);
  context.info(`已进入会话 ${choice.open.slice(0,8)}（${opened?.status??'未知'}）`);
  await context.recover?.();
}
