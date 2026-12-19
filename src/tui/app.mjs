import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {basename,relative,isAbsolute,sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {toolLabel,toolResult,approvalText} from './activity.mjs';
import {createCommands} from './commands.mjs';
import {followTurn} from './turn-stream.mjs';
import {readUsage,summary,usageLines} from './usage.mjs';
const aliases=new Map([['models','model'],['session','sessions'],['tokens','usage'],['stats','usage'],['speed','usage'],['cost','usage'],['quit','exit']]);

function matchProject(projects,cwd){
  return projects.filter(({path})=>{
    if(!path||!isAbsolute(path))return false;
    const rel=relative(path,cwd);
    return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep);
  }).sort((a,b)=>b.path.length-a.path.length)[0];
}

async function resolveProject(client,cwd,options){
  const directory=realpathSync.native(cwd);
  const projects=await client.projects();
  const match=matchProject(projects,directory);
  if(match)return match;
  if(options.report)throw new Error('当前目录没有已注册项目，未新建项目或会话');
  if(options.resume||options.continue)throw new Error('当前目录没有已注册项目，无法恢复会话');
  const name=basename(directory)||directory;
  let created;
  try{
    created=await client.createProject({name,path:directory});
  }
  catch(error){
    const existing=matchProject(await client.projects(),directory);
    if(!existing||relative(existing.path,directory))throw error;
    return existing;
  }
  // 未设置策略时服务端默认 full_access。只收紧新项目，版本冲突由服务端拒绝。
  await client.post('/api/permissions',{projectId:created.id,subject:'apix',mode:'ask_approval',version:0});
  return {id:created.id,name,path:directory};
}

export function createApp({client,ui,version,port,options={},cwd=process.cwd()}){
  const state={lastEventId:0,closing:false};
  const oneShot=Boolean(options.prompt);
  const info=text=>ui.line('info',text);
  const problem=text=>ui.line('error',text);
  const reason=error=>error.message;
  const choose=(title,items)=>ui.choose(title,items);
  const busy=()=>state.details.busy||['running','waiting_agents'].includes(state.details.status);
  const listProjectSessions=()=>client.sessions(state.project.id);
  const queue=[];
  let localRequest='',submittedAt;
  const runningTools=new Map();
  function discardQueue(){
    if(!queue.length)return;
    info('已取消 '+queue.length+' 条排队消息，可按 ↑ 从输入历史取回');
    queue.length=0;
  }
  function enqueue(text){
    if(text==='/queue clear')discardQueue();
    else if(text==='/queue')info(queue.length?'排队中\n'+queue.map((x,i)=>(i+1)+'. '+x).join('\n'):'当前没有排队消息');
    else if(text.startsWith('/'))info('运行中支持 /stop、/queue 和 /queue clear。其他命令请在本轮结束后执行。');
    else if(queue.length>=8)problem('队列已满，消息未发送。按 ↑ 可取回');
    else queue.push(text);
    return queue.length;
  }
  let signature='';
  function updateHeader(){
    const header={project:state.project.name,agent:state.bot,team:state.workMode,model:state.model,
      session:state.sessionId,status:state.details.status,version,path:cwd,port,projectPath:state.project.path,
      policy:state.details.policy?.mode??'',provider:state.providerName??'',
      effort:state.effort??'',contextWindow:state.contextWindow??'',tokens:state.usage?.tokens??'',
      rate:state.usage?.rate??'',occupancy:state.usage?.occupancy??''};
    const next=JSON.stringify(header);
    if(signature!==next)ui.header(header);
    signature=next;
  }
  function applyDetails(details){
    if(details.id!==state.sessionId||details.project_id!==state.project.id)throw new Error('会话与当前项目不匹配');
    state.details=details;
    state.bot=details.bot?.name??'';
    state.workMode=details.workMode??details.work_mode??'';
    updateHeader();
  }
  function render({kind,body,role,created_at},background){
    if(kind==='message'){
      if(localRequest&&body.requestId===localRequest)localRequest='';
      else ui.line('user',body.content);
    }
    else if(kind==='activity')info(body.content);
    else if(kind==='answer'&&(background||ui.preview))ui.line('assistant',body.content);
    else if(kind==='answer'){
      ui.delta(body.content);
      ui.end();
    }else if(kind==='tool_started'){
      runningTools.set(body.tool,{body,created_at});
      ui.line('tool',toolLabel(body)+' 运行中');
    }else if(kind==='tool_result'){
      ui.line('tool',toolResult(body,created_at,runningTools.get(body.tool)));
      runningTools.delete(body.tool);
    }else if(kind==='delivery_summary'&&body.files?.length){
      info('本轮涉及 '+body.files.length+' 个文件 · /diff 查看变更');
    }
    else if(kind==='request_answer')info(typeof body.approved==='boolean'?`${body.approved?'已批准':'已拒绝'} ${body.tool}`:body.content||body.selected?.join('、'));
    else if(kind==='task_baseline_limited')info(`工作区扫描受限 · ${body.reason||'无法建立变更基线'}`);
    else if(kind==='stopped')info('本轮执行已停止。直接输入可另开对话，/recover 可核对并继续上轮。');
    else if(body.error)problem(body.error);
    else if(body.content||body.message)ui.line(role==='assistant'?'assistant':'info',body.content||body.message);
  }
  let usageKey='';
  async function loadUsage(signal){
    const id=state.sessionId;
    const data=await readUsage(client,id,signal);
    if(signal?.aborted||state.closing||state.sessionId!==id)return;
    state.usage=summary(data);
    updateHeader();
    return data;
  }
  async function pendingEvents(id,latest,signal){
    const events=[...latest.events];
    let cursor=latest.previousEventId;
    while(state.lastEventId&&cursor>state.lastEventId){
      const page=await client.events(id,cursor,signal);
      events.unshift(...page.events);
      cursor=page.previousEventId;
    }
    return events;
  }
  function renderEvents(events,background){
    for(const event of events){
      if(event.id<=state.lastEventId)continue;
      render(event,background);
      state.lastEventId=event.id;
    }
  }
  const streaming=Boolean(ui.interactive||ui.streaming);
  const canStream=()=>streaming&&state.details.streamVersion===1&&state.details.status==='running'&&
    typeof client.streamTurn==='function'&&Number.isSafeInteger(state.details.version);
  async function refresh({signal,meta=false}={}){
    const id=state.sessionId;
    const details=await client.session(id,signal);
    const events=await pendingEvents(id,details,signal);
    const model=meta?await client.conversationModel(id,signal):null;
    if(signal?.aborted||id!==state.sessionId||state.closing)return;
    if(model){
      state.model=model.settings.model;
      state.effort=model.settings.reasoningEffort||'';
      state.contextWindow=model.settings.contextWindow||'';
      state.providerName=model.providerName;
    }
    applyDetails(details);
    if(model&&!model.supportsProviderSelection&&options.alternative&&!state.legacyNotified){
      state.legacyNotified=true;
      info(`当前服务不支持跨供应商切换。可另开终端运行 apix --port ${options.alternative}，两个实例的历史独立。`);
    }
    renderEvents(events,Boolean(signal));
    if(streaming)ui.preview?.(busy()&&typeof details.liveAnswer==='string'?details.liveAnswer:'');
    // 仅在会话稳定且有变化时读取上下文，避免每次轮询都重建提示词。
    const nextKey=JSON.stringify([id,state.lastEventId,details.task_id,details.status,state.model,details.compacted_through]);
    if(ui.interactive&&!busy()&&usageKey!==nextKey&&(state.lastEventId||details.status!=='idle')){
      try{
        const data=await loadUsage(AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(2500)]));
        if(data)usageKey=nextKey;
      }catch{
        if(!signal?.aborted&&id===state.sessionId){usageKey=nextKey;state.usage=null;updateHeader();}
      }
      if(signal?.aborted||id!==state.sessionId)return;
    }
    const request=details.pending??details.workerInteractions?.[0];
    if(signal&&request&&request.id!==state.notified){
      state.notified=request.id;
      info('有待处理请求，按回车查看');
    }
  }
  async function attach(details){
    if(details.project_id!==state.project.id)throw new Error('该会话属于其他项目，无法恢复');
    if(details.archived_at||details.deleted_at||details.message_channel)throw new Error('请选择当前项目的活跃主对话');
    discardQueue();runningTools.clear();localRequest='';ui.preview?.('');
    state.sessionId=details.id;
    state.usage=null;usageKey='';
    state.lastEventId=oneShot?(details.events.at(-1)?.id??0):0;
    state.deferred=null;
    await refresh({meta:true});
    return state.details;
  }
  async function resolveId(value,sessions){
    const id=value.replace(/^#/,'');
    if(!/^[a-f0-9-]{6,35}$/i.test(id))return id;
    const list=sessions??await listProjectSessions();
    const matches=list.filter(s=>s.id.toLowerCase().startsWith(id.toLowerCase()));
    if(matches.length!==1)throw Error(matches.length?'有多个匹配会话，请多输入几位 ID':'当前项目找不到该活跃会话');
    return matches[0].id;
  }
  async function openSession(id){
    id=await resolveId(id);
    if(!/^[a-zA-Z0-9_-]+$/.test(id))throw new Error('会话 ID 无效');
    return attach(await client.session(id));
  }
  async function createSession(){
    return attach(await client.createSession({projectId:state.project.id}));
  }
  async function selectSession(latest=false){
    const sessions=await listProjectSessions();
    if(!sessions.length)throw new Error('本项目没有可恢复的会话');
    const index=latest?0:await choose('恢复哪个会话',sessions.map(s=>({label:s.title,description:`${s.status} · ${s.id.slice(0,8)}`})));
    if(index>=0)return openSession(sessions[index].id);
  }
  async function answer({pending:p,version,id}){
    const body={version,requestId:p.id};
    info(p.question);
    if(p.kind==='approval'){
      info(approvalText(p.tool,p.args));
      const index=await choose('需要你的决定',[{label:'暂不处理'},{label:'拒绝'},{label:'批准'}]);
      if(index!==1&&index!==2)return false;
      body.approved=index===2;
    }else{
      const choices=p.options??[];
      body.selected=[];
      if(choices.length&&p.multiple){
        choices.forEach((option,i)=>info(`${i+1}. ${option}`));
        const line=await ui.ask('多选编号以逗号分隔，或输入回答');
        if(!line?.trim())return false;
        if(/^[\d,，\s]+$/.test(line))body.selected=[...new Set(line.trim().split(/[,，\s]+/).map(i=>choices[Number(i)-1]))];
        else body.content=line;
      }else if(choices.length){
        const index=await choose(p.question,[...choices,'输入回答'].map(label=>({label})));
        if(index<0)return false;
        if(index<choices.length)body.selected=[choices[index]];
      }
      if(!body.content&&(!body.selected.length||body.selected.includes('以上都不是，我来补充'))){
        body.content=await ui.ask('请输入回答');
        if(!body.content?.trim())return false;
      }
    }
    applyDetails(await client.reply(id,body));
    return true;
  }
  async function answerWorker(item){
    const {request,employee,permissionVersion,runId,id}=item;
    info('员工 '+employee+' 请求确认');
    let answer;
    if(item.kind==='approval'){
      info(approvalText(request.tool||item.kind,request.args??request));
      const index=await choose('仅对本次操作生效',[{label:'暂不处理'},{label:'拒绝'},{label:'批准'}]);
      if(index!==1&&index!==2)return false;
      answer={decision:index===2?'approve':'deny'};
    }else{
      if(!request.questions?.length)throw new Error('请在工作台核对此请求');
      const answers=Object.create(null);
      for(const q of request.questions){
        info(q.question);
        if(q.options?.length)info(q.options.map(o=>o.label??o).join(' / '));
        const value=await ui.ask('请输入回答');
        if(!value?.trim())return false;
        answers[q.id??q.question]=['claude','cli'].includes(request.answerFormat)?value:{answers:[value]};
      }
      answer={answers};
    }
    await client.post('/api/runs/'+encodeURIComponent(runId)+'/interactions/'+encodeURIComponent(id)+'/answer',{
      requestId:randomUUID(),expectedPermissionVersion:permissionVersion,answer,
    });
    info('已提交员工请求的答复');
    return true;
  }
  async function watchTurn(signal){
    const {id,version}=state.details;
    const projectId=state.project.id;
    const current=()=>!signal.aborted&&!state.closing&&state.sessionId===id&&state.details.version===version;
    let firstMs,lastText,chars=0;
    const started=submittedAt??performance.now();
    try{
      await followTurn({client,id,projectId,version,signal,
        onReconnect(){
          if(!current())return;
          ui.preview?.('');lastText=undefined;
          ui.streamStatus?.({phase:'reconnecting'});
        },
        async onFrame({text,phase,tool,step,cursor}){
          if(!current())return;
          if(text&&!firstMs)firstMs=Math.max(1,Math.round(performance.now()-started));
          // 工具和审批来自已提交的历史。分片不查询详情，也不预先展示下一轮事件。
          if(cursor>state.lastEventId){
            const latest=await client.events(id,undefined,signal);
            const events=await pendingEvents(id,latest,signal);
            if(!current())return;
            renderEvents(events.filter(e=>e.id<=cursor),true);
          }
          if(text!==lastText){
            chars=lastText&&text.startsWith(lastText)?chars+Array.from(text.slice(lastText.length)).length:Array.from(text).length;
            lastText=text;ui.preview?.(text);
          }
          ui.streamStatus?.({phase,step,chars,firstMs,...(tool?{tool:toolLabel({tool})}:{})});
        },
      });
      return true;
    }catch{
      if(current()){
        ui.preview?.('');
        info('实时连接暂不可用，已切换为定时同步。');
      }
      return false;
    }finally{if(current())ui.streamStatus?.(null);}
  }
  async function waitRunning(){
    let stop,fallback=false;
    const controller=new AbortController();
    ui.setInterrupt(()=>{
      discardQueue();controller.abort();
      stop??=client.stopSession(state.sessionId).catch(error=>problem(reason(error)));
    },'',ui.interactive&&!oneShot?enqueue:undefined,queue.length);
    try{
      while(busy()&&!state.details.workerInteractions?.length){
        if(!fallback&&!controller.signal.aborted&&canStream()){
          fallback=!await watchTurn(controller.signal);
        }else await delay(ui.interactive&&state.details.status==='running'?(state.details.liveAnswer?100:220):400);
        if(stop)await stop;
        await refresh();
        if(state.details.childAttention?.childSessionId===state.details.child_session_id&&state.details.status==='waiting_agents'){
          info('委派需要处理，请在 ApiX 协作进度中核对');
          break;
        }
      }
    }finally{
      controller.abort();submittedAt=undefined;ui.streamStatus?.(null);
      ui.setInterrupt(null);
      await stop;
      if(stop||state.details.status!=='completed'||state.details.pending||state.details.workerInteractions?.length)discardQueue();
    }
  }
  async function prompt(){
    // 只允许一个在途的后台刷新。输入结束立即取消，旧响应不能写入下一会话。
    const controller=new AbortController();
    let timer;
    async function poll(){
      try{
        await refresh({signal:controller.signal,meta:true});
        if(!controller.signal.aborted&&canStream()){
          await watchTurn(controller.signal);
          if(!controller.signal.aborted)await refresh({signal:controller.signal,meta:true});
        }
      }
      catch(error){if(!controller.signal.aborted)problem(reason(error));}
      if(!controller.signal.aborted)timer=setTimeout(poll,1800);
    }
    timer=setTimeout(poll,1800);
    try{
      return await ui.ask();
    }
    finally{
      clearTimeout(timer);
      controller.abort();
    }
  }
  const commands=createCommands({client,ui,state,options,version,port,info,problem,reason,choose,
    refresh,applyDetails,busy,createSession,openSession,selectSession,updateHeader,recover,loadUsage});
  async function command(input){
    if(input==='/')return commands.pick();
    const [name,...args]=input.slice(1).split(/\s+/);
    const cmd=commands.list.find(item=>item.name===(aliases.get(name)??name));
    if(!cmd)throw new Error('未知命令，输入 /help 查看全部命令');
    return cmd.run(args.join(' '));
  }
  async function recover(){
    const {id,status,version}=state.details;
    if(!['stopped','attention'].includes(status))return;
    if(state.details.chatRecoveryAvailable){
      const choice=await choose('上次技术问答被工作区扫描误拦，未执行工具',[
        {label:'继续聊天',description:'保留记录，不重发原问题'},
        {label:'重新回答上一题',description:'在本会话重试一次，会调用模型'},
      ]);
      if(choice===1)applyDetails(await client.resumeSession(id,{version,confirmed:true}));
      return;
    }
    if(state.details.modelConfigurationBlocked){
      if(!ui.interactive)return info('上轮模型配置不可用，请用 /model 选好模型后再用 /recover');
      const old=state.sessionId;
      const choice=await choose('上轮模型配置不可用',[
        {label:'仅查看记录'},
        {label:'选择模型后重试上一条消息'},
      ]);
      if(choice!==1)return;
      const saved=await command('/model');
      if(!saved||old!==state.sessionId)return;
      await refresh();
      if(state.details.modelConfigurationBlocked)applyDetails(await client.resumeSession(id,{version:state.details.version,retryModel:true}));
      return;
    }
    const index=await choose('请核对上轮执行结果及原进程状态',[{label:'仅查看记录'},{label:'已确认原进程停止，继续上轮执行'}]);
    if(index===1)applyDetails(await client.resumeSession(id,{version,confirmed:true}));
  }
  async function sendText(text){
    if(state.details.status==='stopped'){
      if(oneShot||!ui.interactive)throw Error('会话已停止，消息未发送。请用 /new 新建对话，或在交互终端输入 /recover 核对上轮。');
      const action=await choose('当前会话已停止，这条新消息还未发送',[
        {label:'新建对话并发送',description:'使用默认配置，只发送刚输入的内容'},
        {label:'返回原会话',description:'↑ 取回输入，/recover 核对上轮'},
      ]);
      if(action!==0){info('未发送，按 ↑ 可取回刚才的输入');return false;}
      const next=await createSession();
      info(`已新建会话 #${next.id.slice(0,8)} · ${state.model||'默认模型'}`);
    }
    if(!state.model&&ui.interactive&&!oneShot){
      info('当前会话没有模型，请选择后发送这条消息。Esc 取消发送。');
      await command('/model');
      if(!state.model){info('未发送，按 ↑ 可取回刚才的输入');return false;}
    }
    let cancel=false;
    const requestId=randomUUID();
    submittedAt=performance.now();
    if(ui.terminal&&!oneShot){localRequest=requestId;ui.line('user',text);}
    if(streaming)ui.setInterrupt?.(()=>{cancel=true;discardQueue();},'正在提交消息',oneShot?undefined:enqueue,queue.length);
    try{
      const details=await client.sendMessage(state.sessionId,text,requestId);
      applyDetails(details);
      if(cancel&&busy())applyDetails(await client.stopSession(details.id));
      return true;
    }catch(error){
      if(/普通消息不会重放中断操作/.test(error.message)){
        await refresh();
        throw Error('会话已中断，消息未发送。按 ↑ 取回输入，或用 /recover 核对上轮、/new 新建会话。');
      }
      throw error;
    }finally{if(streaming)ui.setInterrupt?.(null);if(!busy())submittedAt=undefined;}
  }
  async function start(){
    state.project=await resolveProject(client,cwd,options);
    if(options.report==='usage'){
      const sessions=await listProjectSessions();
      const wanted=options.resume&&await resolveId(options.resume,sessions);
      const target=wanted?sessions.find(item=>item.id===wanted):sessions[0];
      if(!target)throw Error('当前项目找不到对应的活跃会话');
      info(`${state.project.name} · ${target.title} · ${target.id}`);
      for(const text of usageLines(await readUsage(client,target.id)))info(text);
      return 0;
    }
    if(options.report==='sessions'||(options.resume===true&&ui.terminal&&!oneShot)){
      await command('/sessions');
      if(!state.sessionId)return 0;
    }else if(typeof options.resume==='string')await openSession(options.resume);
    else if(options.resume||options.continue){
      if(!await selectSession(options.continue))return oneShot?1:0;
    }else await createSession();
    if(options.agent)await commands.applyAgent(options.agent);
    if(options.model)await commands.applyModel(options.model);
    if(options.team)await commands.applyTeam(options.team);
    if(!ui.interactive)info(`项目 ${state.project.name} · 会话 ${state.sessionId.slice(0,8)}（${state.details.status}）`);
    if(!oneShot&&(options.continue||options.resume)&&!(options.resume===true&&ui.terminal))await recover();
    let sent=false;
    while(!state.closing){
      await refresh();
      if(busy())await waitRunning();
      const {status}=state.details;
      const pending=state.details.pending??state.details.workerInteractions?.[0];
      if(pending&&options.streamJson)throw Error('本轮等待用户确认，请回到交互终端使用 --resume '+state.sessionId);
      if(pending&&pending.id!==state.deferred){
        try{
          const answered=state.details.pending?await answer(state.details):await answerWorker(pending);
          if(answered)continue;
        }
        catch(error){
          if(oneShot)throw error;
          problem(reason(error));
        }
        state.deferred=pending.id;
        info('请求已保留，按回车重新查看');
      }
      if(oneShot&&(sent||pending||busy())){
        if(sent&&status==='completed'&&!pending&&!busy())break;
        throw new Error(`本轮未完成（${status}），请用 --resume ${state.sessionId} 核对`);
      }
      if(queue.length&&(status!=='completed'||pending||busy()))discardQueue();
      const input=oneShot?options.prompt:queue.shift()??await prompt();
      if(input===null)break;
      const text=input.trim();
      if(!text){
        state.deferred=null;
        continue;
      }
      try{
        if(!oneShot&&text.startsWith('/'))await command(text);
        else{
          if(state.details.pending||state.details.workerInteractions?.length){
            state.deferred=null;
            throw new Error('请先处理待回答请求，再发送消息');
          }
          sent=await sendText(text);
          if(!sent)discardQueue();
        }
      }catch(error){
        discardQueue();
        if(oneShot)throw error;
        problem(reason(error));
      }
    }
    info(`会话已保留，可用 --resume ${state.sessionId} 继续`);
    return 0;
  }
  return {start};
}
