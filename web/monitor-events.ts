interface Input {command?:unknown;path?:unknown;file_path?:unknown;filePath?:unknown}
interface Block {type:string;id?:string;name?:string;input?:Input;tool_use_id?:string;is_error?:boolean}
export interface MonitorEvent {
  run_id:string; source:string; kind:string; created_at?:string;
  payload?:{
    item?:{id?:string;type?:string;status?:string;command?:unknown;exit_code?:number;changes?:{path?:unknown}[]};
    toolName?:string;args?:Input;isError?:boolean;
    message?:{content?:Block[]};
    tool_id?:string;tool_name?:string;parameters?:Input;status?:string;
    part?:{type?:string;callID?:string;tool?:string;state?:{input?:Input;status?:string}};
  };
}
interface Call {name?:string;input?:Input}

// Events arrive newest first. Keep command contents local to this pass, never in the view model.
export function runEvidence(events:MonitorEvent[],now:number){
  const paths=new Set<string>();
  const pending=new Map<string,Call>();
  const seen=new Set<string>();
  let pi:Call|undefined,piDepth=0;
  let last='';
  const streak:{at:number;failed:boolean}[]=[];
  function reset(){last='';streak.length=0;}
  function command(value:unknown,failed:boolean,at:number){
    if(typeof value!=='string'||!value.trim()||!Number.isFinite(at)||at>now){reset();return;}
    if(value!==last||at<(streak.at(-1)?.at??0))reset();
    last=value;
    streak.push({at,failed});
  }
  function finish(call:Call|undefined,failed:boolean|undefined,at:number){
    if(!call||typeof failed!=='boolean'){reset();return;}
    const {name,input}=call;
    if(name==='bash'||name==='Bash'||name==='run_shell_command'){
      command(input?.command,failed,at);return;
    }
    reset();
    if(!failed&&['write','edit','Write','Edit','MultiEdit','write_file','replace'].includes(name??'')){
      const path=input?.path??input?.file_path??input?.filePath;
      if(typeof path==='string')paths.add(path);
    }
  }
  for(const event of [...events].reverse()){
    const {source,kind,payload:p}=event;
    const at=Date.parse(event.created_at??'');
    if(!p)continue;
    if(source==='codex-jsonl'&&kind==='item.completed'){
      const item=p.item;
      if(item?.id){if(seen.has(item.id))continue;seen.add(item.id);}
      if(item?.type==='command_execution'&&['completed','failed'].includes(item.status??'')){
        command(item.command,item.status==='failed'||(typeof item.exit_code==='number'&&item.exit_code!==0),at);
      }else{
        reset();
        if(item?.type==='file_change'&&item.status==='completed'&&Array.isArray(item.changes)){
          for(const change of item.changes)if(typeof change?.path==='string')paths.add(change.path);
        }
      }
    }else if(source==='pi-rpc'){
      // The stored Pi events omit call IDs. Discard overlapping batches rather than guessing pairs.
      if(kind==='tool_execution_start'){
        pi=++piDepth===1?{name:p.toolName,input:p.args}:undefined;
      }else if(kind==='tool_execution_end'){
        if(piDepth>0)piDepth--;
        finish(pi?.name===p.toolName?pi:undefined,p.isError,at);pi=undefined;
      }
    }else if(source==='claude-stream'&&Array.isArray(p.message?.content)){
      for(const block of p.message.content){
        if(kind==='assistant'&&block?.type==='tool_use'&&block.id)pending.set(block.id,block);
        if(kind==='user'&&block?.type==='tool_result'&&block.tool_use_id){
          finish(pending.get(block.tool_use_id),block.is_error,at);pending.delete(block.tool_use_id);
        }
      }
    }else if(source==='gemini-stream'&&p.tool_id){
      if(kind==='tool_use')pending.set(p.tool_id,{name:p.tool_name,input:p.parameters});
      if(kind==='tool_result'){
        finish(pending.get(p.tool_id),p.status==='success'?false:p.status==='error'?true:undefined,at);
        pending.delete(p.tool_id);
      }
    }else if(source==='opencode-stream'&&kind==='tool_use'&&p.part?.type==='tool'){
      const {state,tool,callID}=p.part;
      if(state?.status!=='completed'&&state?.status!=='error')continue;
      if(callID){if(seen.has(callID))continue;seen.add(callID);}
      finish({name:tool,input:state.input},state.status==='error',at);
    }
  }
  const recent=streak.filter(entry=>now-entry.at<=60000);
  const burst=recent.filter(entry=>now-entry.at<=20000);
  const failed=recent.slice(recent.map(entry=>entry.failed).lastIndexOf(false)+1);
  const hits=burst.length>=5?burst:failed.length>=3?failed:[];
  return {paths,warning:hits.length?`疑似命令循环 · 近 ${hits===burst?20:60} 秒连续完成同一命令 ${hits.length} 次，失败 ${hits.filter(entry=>entry.failed).length} 次`:''};
}
