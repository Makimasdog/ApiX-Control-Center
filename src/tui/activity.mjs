import {fit,safe} from './layout.mjs';

const names={read_file:'读取',write_file:'写入',edit_file:'编辑',apply_patch:'应用补丁',list_files:'列出目录',search_files:'搜索',
  run_command:'执行命令',run_check:'运行检查',verify:'验证',delegate:'委派',delegate_subagent:'委派子任务',diagnose_project:'诊断项目',
  search_knowledge:'检索知识库',remember:'记录记忆'};

// 日常进度只显示定位信息。命令参数、文件内容和工具返回值不进入摘要。
export function toolLabel({tool,args}){
  const location=args?.path??args?.filePath??args?.directory;
  const target=typeof location==='string'?fit(location,64):'';
  return [names[tool]||fit(tool||'工具',40),target].filter(Boolean).join('  ');
}
export function toolResult(body,at,start){
  const elapsed=Date.parse(at)-Date.parse(start?.created_at);
  const duration=elapsed>=0?(elapsed<1000?`${elapsed} ms`:`${(elapsed/1000).toFixed(1)} s`):'';
  const error=body.ok===false?fit(body.error||'请查看工具记录',96):'';
  return [toolLabel(start?.body??body),body.reused?'已复用':duration,error,body.ok===false?'失败':'完成'].filter(Boolean).join(' · ');
}
export function recentTools(events){
  const tools=new Map(),lines=[];
  for(const event of events){
    const {body,kind,created_at:at}=event;
    if(kind==='tool_started')tools.set(body.tool,event);
    if(kind==='tool_result'){
      lines.push(`#${event.id}  ${toolResult(body,at,tools.get(body.tool))}`);
      tools.delete(body.tool);
    }
  }
  for(const event of tools.values())lines.push(`#${event.id}  ${toolLabel(event.body)} · 未见结果`);
  return lines.slice(-12);
}
export function approvalText(tool,args){
  const fields=Object.entries(args??{}).map(([key,value])=>{
    const text=typeof value==='string'?value:JSON.stringify(value,null,2);
    return `  ${key}  ${safe(text).replaceAll('\n','\n    ')}`;
  });
  return [`工具 ${tool} · 仅批准本次操作`,...fields].join('\n');
}
