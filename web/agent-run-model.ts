/**
 * agent-run-model.ts - Run 事件折叠
 *
 * 所属层级：Web 界面 / 展示模型
 * 核心功能：
 *   1. foldAgentRun：旧的增量折叠（保留给已有调用与单元测试）
 *   2. groupRunEvents：B4 过程组，按 kind 白名单分组并守恒事件条数
 * 约束：纯函数，不碰 DOM；runtime.error 永不折叠；未知 kind 走兜底，不抛错。
 */
export interface RunEvent {id:number;runId:string;kind:string;occurredAt:string;payload:Record<string,any>}
export interface RunNode {id:string;kind:string;text:string;status?:string}

export function foldAgentRun(runId:string,events:RunEvent[]):RunNode[]{
  const unique=new Map(events.filter(e=>e.runId===runId).map(e=>[e.id,e])),nodes=new Map<string,RunNode>();
  for(const e of [...unique.values()].sort((a,b)=>a.id-b.id)){
    const p=e.payload;
    if(e.kind==='output.delta'){const id='output:'+p.turnId+':'+p.nodeId,node=nodes.get(id)??{id,kind:'output',text:''};node.text+=p.text??'';nodes.set(id,node);}
    else if(e.kind==='tool.started'||e.kind==='tool.finished'){const id='tool:'+p.turnId+':'+p.toolCallId;nodes.set(id,{id,kind:'tool',text:p.name+' · '+(p.summary??''),status:e.kind==='tool.started'?'执行中':p.status??'未知'});}
    else if(e.kind==='turn.started'||e.kind==='turn.finished'){const id='turn:'+p.turnId;nodes.set(id,{id,kind:'turn',text:'处理回合',status:e.kind==='turn.started'?'运行中':p.status??'未知'});}
    else if(e.kind==='runtime.error')nodes.set('error:'+e.id,{id:'error:'+e.id,kind:'error',text:p.message??'运行失败'});
  }
  return [...nodes.values()];
}

export type RunGroupKind = 'lifecycle'|'tool'|'output'|'interaction'|'delivery'|'error'|'unknown';

export interface RunGroup {
  id: string;
  kind: RunGroupKind;
  title: string;
  summary: string;
  status: string;
  count: number;
  running: boolean;
  error: boolean;
  body: string;
  eventIds: number[];
}

export interface RunGrouping {
  groups: RunGroup[];
  total: number;
  usageCount: number;
  errorCount: number;
}

function payloadText(payload: unknown): string {
  if (payload === null || payload === undefined) return '';
  if (typeof payload === 'string') return payload;
  try { return JSON.stringify(payload); } catch { return String(payload); }
}

function clip(value: string, limit = 600): string {
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

function append(group: RunGroup, event: RunEvent, line: string): void {
  group.count += 1;
  group.eventIds.push(event.id);
  group.body = group.body ? group.body + '\n' + line : line;
}

/**
 * 按 kind 白名单分组：
 * 生命周期 / 工具 / 输出 / 交互 / 投递 / 用量 / 异常。
 * 返回的 total 是去重后的源事件数；sum(group.count) + usageCount === total。
 */
export function groupRunEvents(runId: string, events: RunEvent[]): RunGrouping {
  const unique = new Map(events.filter(event => event.runId === runId).map(event => [event.id, event]));
  const ordered = [...unique.values()].sort((left, right) => left.id - right.id);
  const groups = new Map<string, RunGroup>();
  let usageCount = 0;
  let output: RunGroup | null = null;

  for (const event of ordered) {
    const payload = event.payload ?? {};
    if (event.kind === 'usage.updated') {
      usageCount += 1;
      output = null;
      continue;
    }
    if (event.kind === 'output.delta') {
      if (!output) {
        output = {id: `output:${event.id}`,kind:'output',title:'输出',summary:'',status:'',count:0,running:false,error:false,body:'',eventIds:[]};
        groups.set(output.id, output);
      }
      output.count += 1;
      output.eventIds.push(event.id);
      output.body += String(payload.text ?? '');
      output.summary = `${output.body.length} 字符`;
      continue;
    }
    output = null;

    if (event.kind === 'tool.started' || event.kind === 'tool.finished') {
      const id = `tool:${String(payload.turnId ?? '')}:${String(payload.toolCallId ?? event.id)}`;
      const name = String(payload.name ?? payload.tool ?? '工具');
      let group = groups.get(id);
      if (!group) {
        group = {id,kind:'tool',title:`工具 · ${name}`,summary:'',status:'',count:0,running:false,error:false,body:'',eventIds:[]};
        groups.set(id, group);
      }
      append(group, event, `${event.kind === 'tool.started' ? '开始' : '结束'} · ${name}${payload.summary ? ' · ' + String(payload.summary) : ''}${payload.status ? ' · ' + String(payload.status) : ''}`);
      group.running = event.kind === 'tool.started';
      group.status = event.kind === 'tool.started' ? '执行中' : String(payload.status ?? '已结束');
      group.summary = `${group.count} 条事件`;
      if (event.kind === 'tool.finished' && (payload.error || payload.status === 'failed' || payload.status === 'error')) group.error = true;
      continue;
    }

    if (event.kind === 'turn.started' || event.kind === 'turn.finished') {
      const id = `turn:${String(payload.turnId ?? event.id)}`;
      let group = groups.get(id);
      if (!group) {
        group = {id,kind:'lifecycle',title:'处理回合',summary:'',status:'',count:0,running:false,error:false,body:'',eventIds:[]};
        groups.set(id, group);
      }
      append(group, event, event.kind === 'turn.started' ? '回合开始' : `回合结束 · ${String(payload.status ?? '已结束')}`);
      group.running = event.kind === 'turn.started';
      group.status = event.kind === 'turn.started' ? '运行中' : String(payload.status ?? '已结束');
      group.summary = `${group.count} 条事件`;
      continue;
    }

    if (event.kind === 'runtime.bound' || event.kind === 'runtime.closed') {
      let group = groups.get('runtime');
      if (!group) {
        group = {id:'runtime',kind:'lifecycle',title:'运行生命周期',summary:'',status:'',count:0,running:false,error:false,body:'',eventIds:[]};
        groups.set('runtime', group);
      }
      append(group, event, event.kind === 'runtime.bound' ? '运行时已绑定' : `运行已关闭 · ${String(payload.phase ?? payload.evidence ?? '')}`);
      group.status = event.kind === 'runtime.bound' ? '已绑定' : '已关闭';
      group.summary = `${group.count} 条事件`;
      continue;
    }

    if (event.kind === 'interaction.opened' || event.kind === 'interaction.resolved') {
      const id = `interaction:${String(payload.interactionId ?? payload.id ?? event.id)}`;
      let group = groups.get(id);
      if (!group) {
        group = {id,kind:'interaction',title:'交互',summary:'',status:'',count:0,running:false,error:false,body:'',eventIds:[]};
        groups.set(id, group);
      }
      const opened = event.kind === 'interaction.opened';
      append(group, event, opened ? `提问 · ${String(payload.question ?? payload.summary ?? '等待回答')}` : `回答 · ${String(payload.answer ?? payload.summary ?? '已解决')}`);
      group.running = opened;
      group.status = opened ? '等待回答' : '已回答';
      group.summary = `${group.count} 条事件`;
      continue;
    }

    if (event.kind === 'message.delivery') {
      groups.set(`delivery:${event.id}`, {id:`delivery:${event.id}`,kind:'delivery',title:'消息投递',summary:String(payload.summary ?? payload.state ?? '已投递'),status:String(payload.state ?? ''),count:1,running:false,error:false,body:clip(payloadText(payload)),eventIds:[event.id]});
      continue;
    }

    if (event.kind === 'runtime.error') {
      groups.set(`error:${event.id}`, {id:`error:${event.id}`,kind:'error',title:'运行异常',summary:String(payload.message ?? '运行失败'),status:'失败',count:1,running:false,error:true,body:clip(payloadText(payload)),eventIds:[event.id]});
      continue;
    }

    groups.set(`event:${event.id}`, {id:`event:${event.id}`,kind:'unknown',title:event.kind,summary:'',status:'',count:1,running:false,error:false,body:clip(payloadText(payload)),eventIds:[event.id]});
  }

  const groupList = [...groups.values()];
  return {groups:groupList,total:ordered.length,usageCount,errorCount:groupList.filter(group => group.error).length};
}
