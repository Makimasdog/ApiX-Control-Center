import {confirmAction,toast} from './ui.js';
import {needsLaunchPreview} from './launch-path.js';

export class LaunchCancelledError extends Error {
  readonly launchCancelled=true;
  constructor(){super('已取消启动');this.name='LaunchCancelledError';}
}

type Target = {taskSummary?:string;authorized?:boolean;taskLimits?:{files:'none'|'read'|'project';network:boolean;commands:boolean};name:string;agent:string;runtime:string;backend:string;model:string;cwd:string;root:string;decision:'allow'|'ask'|'deny'|'meeting'|'review';cost:string;capMinor?:number|null;unknownCostAccepted?:boolean};
type State = {sessionsStopped:number;revision:number;paused:number;cancelled:number;requested:number;exited:number;unknown:number};
async function control<T>(endpoint:string, body?:unknown):Promise<T> {
  const response = await fetch('/api/execution-control/'+endpoint,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '无法读取执行状态');
  return result;
}

export async function launchFetch(path:string, init?:RequestInit, stillCurrent?:()=>boolean) {
  if (typeof init?.body!=='string' || init.method!=='POST') return fetch(path,init);
  const body = JSON.parse(init.body);
  if (!needsLaunchPreview(path,body)) return fetch(path,init);
  const preview = await control<{targets:Target[];fingerprint:string}>('preview',{path,body});
  const modes = {meeting:'隔离目录，无工具，仅提交规划建议',review:'审查模型只读，可触发主助手返工',allow:'完全访问，可读写文件和运行命令',ask:'逐次审批，授权后可能写文件或运行命令',deny:'只读，执行受限'};
  function restrictions(t:Target) {
    const limits=t.taskLimits;
    if (!limits) return '未指定额外任务限制';
    return '所选限制 · 文件 '+({none:'禁止',read:'只读',project:'项目内读写'}[limits.files] ?? '未知')+' · 网络 '+(limits.network===true?'允许':'禁止')+' · 命令 '+(limits.commands===true?'允许':'禁止');
  }
  const details = preview.targets.map(t=>`${t.name} (${t.agent}) · ${t.runtime} / ${t.backend} · ${t.model}\n目录 ${t.cwd}${t.cwd!==t.root?'\n来源 '+t.root:''}\n${t.authorized===undefined?'':t.authorized?'执行器已授权 · ':'执行器未授权或不可用 · '}${modes[t.decision]} · ${t.cost}\n${restrictions(t)}`).join('\n\n');
  const risk='内容可能发送给模型提供方，实际费用可能高于估算。';
  if(path.startsWith('/api/team-runs/')){
    // 确认前提前说明：费用未知时会在首次调用前停在待决定，避免确认后才发现需要重新规划。
    const team=preview.targets[0],costUnknown=typeof team?.capMinor==='number'||team?.unknownCostAccepted===false;
    const costNote=costUnknown?'\n注意：当前预算下费用未知，确认后可能在调用前停在「等你决定」（尚未调用模型）。届时可按提示「重新规划」'+(team!.capMinor!=null?'将「金额上限」留空':'勾选「我接受实际费用未知」')+'后再确认。':'';
    if(document.querySelector('#confirm-dialog[open]')||!await confirmAction({title:'确认自主开发范围',confirmLabel:'确认范围',message:details+'\n'+risk+'\n边界：不会自动合并或推送，完成后停在待交付由你确认。'+costNote}))throw new LaunchCancelledError();
  } else if (path.startsWith('/api/approvals/')) {
    const current=()=>!stillCurrent || stillCurrent();
    if (!current() || document.querySelector('#confirm-dialog[open]')) throw new Error('审批状态已变化，请重新查看');
    const confirmed=await confirmAction({
      title:'确认启动审批',confirmLabel:'批准启动',
      message:details+'\n'+risk+'\n\n任务 '+preview.targets[0]?.taskSummary+'\n\n批准后，依赖和调度条件满足时将立即启动。',
    });
    if (!confirmed) throw new Error('已取消审批，未提交');
    if (!current()) throw new Error('审批目标已变化，请重新查看');
  } else if (!window.confirm(`启动前确认\n\n${details}\n\n${risk}继续提交并按现有权限审批？`)) throw new LaunchCancelledError();
  const headers = new Headers(init.headers);
  headers.set('X-ApiX-Launch',preview.fingerprint);
  return fetch(path,{...init,headers});
}

export function mountLaunchControls() {
  const bar = document.querySelector('.topbar-actions');
  if (!bar) return;
  const button = document.createElement('button');
  button.type='button';
  button.id='global-emergency-stop';
  button.className='outline-button';
  button.style.cssText='flex:none;color:var(--danger,#d63346);border:1px solid currentColor;font-weight:700;white-space:nowrap;-webkit-app-region:no-drag';
  button.textContent='■ 紧急停止';
  button.dataset.idle='true';
  const updateIdle=()=>{
    const busy=Boolean(document.querySelector('#assistant-status .assistant-status-dot:not([data-status="idle"])'));
    button.dataset.idle=busy||paused?'false':'true';
    button.title=busy||paused?'暂停所有项目的 Agent 调度，取消排队并请求停止运行中的任务和直聊':'当前无运行中的任务；点击紧急停止可暂停所有项目的 Agent 调度';
  };
  new MutationObserver(updateIdle).observe(document.body,{subtree:true,attributes:true,attributeFilter:['data-status']});
  bar.prepend(button);
  const banner=document.createElement('div');
  banner.id='global-stop-status';
  banner.setAttribute('role','status');
  banner.hidden=true;
  bar.closest('.workspace-toolbar')?.after(banner);
  let revision=-1, paused=false;
  function render(state:State) {
    if (state.revision<revision) return '';
    revision=state.revision;
    paused=!!state.paused;
    const summary=`已取消排队 ${state.cancelled} · 已请求停止 ${state.requested} · 确认退出 ${state.exited} · 主助手或审查循环已停 ${state.sessionsStopped} · 未知 ${state.unknown}`;
    button.textContent=paused?'已急停 · 恢复':'■ 紧急停止';
    button.title=paused?summary:'暂停所有项目的 Agent 调度，取消排队并请求停止运行中的任务和直聊';
    banner.hidden=!paused;
    updateIdle();
    const text='所有项目已暂停调度 · '+summary+'。恢复后不会重跑已取消项。';
    if (banner.textContent!==text) banner.textContent=text;
    return summary;
  }
  const refresh=()=>control<State>('status').then(render).catch(()=>{button.title='无法确认全局状态，点击可重试急停';});
  button.onclick=async()=>{
    const resume=paused;
    const expectedRevision=revision;
    button.disabled=true;
    try {
      if (resume && !await confirmAction({title:'恢复所有项目的调度？',confirmLabel:'确认恢复调度',
        message:button.title+'\n\n恢复后允许新任务启动。已取消项不会重跑，未知进程请另行核实。'})) return;
      const result=await control<State>(resume?'resume':'stop',{revision:expectedRevision});
      render(result);
      if (resume) toast('调度已恢复，已取消项不会重跑');
    } catch (error) { toast(String(error)); await refresh(); }
    finally { button.disabled=false; }
  };
  void refresh();
  window.setInterval(()=>{if(!document.hidden && !button.disabled) void refresh();},4000);
}
