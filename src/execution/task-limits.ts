import {ToolError} from '../assistant/tool-governance.js';

export type TaskLimits = {files:'none'|'read'|'project';network:boolean;commands:boolean};

function denied(reason:string):never {
  throw new ToolError('TOOL_FORBIDDEN',`任务限制：${reason}`,'request_owner',{},403);
}

export function assistantLimits(value:unknown):TaskLimits|undefined {
  if(value===undefined)return;
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==3)denied('请完整指定 files、network、commands');
  const {files,network,commands}=value as Record<string,unknown>;
  if((files!=='none'&&files!=='read'&&files!=='project')||typeof network!=='boolean'||typeof commands!=='boolean')denied('无效的文件、网络或命令设置');
  if(!network)denied('主助手需要联网推理，已拒绝启动。可改用离线试用');
  if(files==='none')denied('主助手需要读取项目基线，已拒绝启动');
  // 任意子进程可以自行写文件，不能让只读任务通过解释器间接写入。
  if(commands)denied('任意命令无法保证项目文件范围，请关闭命令');
  return {files,network,commands};
}

export function rejectUnsupportedLimits(input:{taskLimits?:unknown}|null|undefined){
  if(input?.taskLimits!==undefined)denied('此执行器无法保证任务限制，已拒绝启动');
}

const reads=new Set(['read_file','list_files','search_files','get_diff']);
const writes=new Set(['write_file','edit_file']);
export function taskAllows(limits:TaskLimits|undefined,name:string){
  if(!limits)return true;
  if(name==='read_todos'||name==='write_todos')return true;
  if(reads.has(name))return limits.files!=='none';
  if(writes.has(name))return limits.files==='project';
  // 即使是只读技能、检查器或工具发现，也可能启动任意外部程序。
  return false;
}

export function assertTaskTool(limits:TaskLimits|undefined,name:string){
  if(!taskAllows(limits,name))denied(`不允许执行 ${name}，未调用工具或外部执行器`);
}
