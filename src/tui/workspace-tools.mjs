import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {cells} from './layout.mjs';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {readPanel} from './reader.mjs';

const gitOptions=['--no-optional-locks','--literal-pathspecs','-c','core.quotepath=false','-c','core.fsmonitor=false'];
async function git(cwd,args){
  try{
    const {stdout}=await promisify(execFile)('git',[...gitOptions,...args],{cwd,windowsHide:true,timeout:6000,maxBuffer:1024*1024});
    return stdout;
  }catch(error){
    if(error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')throw Error('差异超过 1 MiB，请缩小到单个文件');
    throw Error('无法读取 Git 差异，请核对仓库和文件名');
  }
}
export async function gitPatch(cwd,file,staged=false){
  const path=relative(resolve(cwd),resolve(cwd,file||'.'));
  if(isAbsolute(path)||path==='..'||path.startsWith('..'+sep)||file?.includes('\0'))throw Error('请选择项目内的路径');
  return git(cwd,['diff','--no-color','--no-ext-diff','--no-textconv','--ignore-submodules=all',...(staged?['--cached']:[]),'--',path||'.']);
}
export async function showDiff({state,ui,client,info,choose},argument=''){
  const cwd=state.project.path;
  let staged=/^--staged(?:\s|$)/.test(argument);
  let file=argument.replace(/^--staged(?:\s+|$)/,'').trim().replace(/^"(.*)"$/,'$1');
  if(!argument&&!ui.terminal)return info(await workspaceDiff(cwd));
  if(!argument){
    const read=async cached=>(await git(cwd,['diff','--name-only','--relative','-z','--ignore-submodules=all',...(cached?['--cached']:[]),'--','.'])).split('\0').filter(Boolean).map(path=>({path,cached}));
    const paths=(await Promise.all([read(false),read(true)])).flat();
    if(!paths.length)return info(await workspaceDiff(cwd));
    const index=await choose('查看变更',[{label:'工作区摘要',description:'含未跟踪路径'},...paths.map(item=>({label:item.path,description:item.cached?'已暂存':'未暂存'}))]);
    if(index<0)return;
    if(!index)return info(await workspaceDiff(cwd));
    ({path:file,cached:staged}=paths[index-1]);
  }
  const patch=await gitPatch(cwd,file,staged);
  if(!patch)return info('没有对应的已跟踪差异，可用 /diff 查看工作区摘要');
  if(!ui.terminal)return info(patch.trimEnd());
  await readPanel(ui.terminal,{title:client.safe((staged?'已暂存':'未暂存')+' · '+(file||'全部变更')),text:client.safe(patch)});
}

const names={stableCore:'稳定核心',currentState:'当前状态',system:'系统提示',instructions:'项目指令',memoryIndex:'记忆索引',recalled:'召回记忆',skills:'技能',tools:'工具目录',task:'当前任务',history:'历史消息',toolResults:'工具结果',other:'摘要与其他'};
const format=n=>Number.isFinite(n)?n.toLocaleString('en-US'):'—';
export function contextLines(data){
  const {usedTokens:used,windowTokens:limit,categories}=data;
  if(!Number.isFinite(used)||!(limit>0))return ['当前没有可用的上下文估算'];
  const bar=fraction=>{
    const n=Math.round(Math.min(1,Math.max(0,fraction))*18);
    return '█'.repeat(n)+'░'.repeat(18-n);
  };
  const rows=[`上下文估算  ${format(used)} / ${format(limit)} Token`,`${bar(used/limit)}  ${(100*used/limit).toFixed(1)}%  剩余 ${format(data.remainingTokens)}`];
  for(const [key,count] of Object.entries(categories??{}).filter(([,n])=>Number.isFinite(n)&&n>0).sort((a,b)=>b[1]-a[1])){
    const label=names[key]||key;
    rows.push(`${label}${' '.repeat(Math.max(1,10-cells(label)))}${bar(count/Math.max(1,used))}  ${format(count)}`);
  }
  rows.push(`分类条按已用量占比显示 · 压缩阈值 ${format(data.targetTokens)} · /compact 压缩`);
  return rows;
}

export async function workspaceDiff(cwd){
  if(!cwd)throw Error('未找到当前项目目录');
  try{
    const {stdout}=await promisify(execFile)('git',['--no-optional-locks','-c','core.quotepath=false','-c','core.fsmonitor=false','status','--short','--branch','--ignore-submodules=all','--untracked-files=normal','--','.'],{cwd,windowsHide:true,timeout:5000});
    const [branch,...files]=stdout.trimEnd().split(/\r?\n/);
    return [branch,files.length?`变更路径 ${files.length} · 左列暂存区 / 右列工作区 / ?? 未跟踪`:'工作区干净',...files.slice(0,60),...(files.length>60?[`另有 ${files.length-60} 条未展开`]:[])].join('\n');
  }catch{throw Error('无法读取 Git 状态，请检查项目目录和本机 Git');}
}
