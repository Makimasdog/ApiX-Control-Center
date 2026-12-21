/**
 * git-panel.mjs - 终端 /git 交互管理面板
 *
 * 所属层级：终端界面（TUI）
 * 核心功能：
 *   1. 复用严格所有者项目 Git HTTP 接口（/api/projects/:id/git/*）
 *   2. 支持状态查看、差异浏览、暂存/取消暂存、提交历史、分支管理与提交核对确认
 *   3. 强制权限检查（canWrite）、输出转义（safe）与防陈旧提交核对（expectedState）
 *   4. 不向模型发送任何 Git 命令或差异内容，不绕过鉴权
 */
import {safe} from './layout.mjs';
import {readPanel} from './reader.mjs';

export const GIT_SUBCOMMANDS=[
  {name:'/git status',description:'查看工作区与暂存区状态'},
  {name:'/git diff',description:'查看文件差异 [--staged|--untracked|--conflict] [路径]'},
  {name:'/git stage',description:'暂存文件 [路径... | --all]'},
  {name:'/git unstage',description:'取消暂存 [路径... | --all]'},
  {name:'/git commit',description:'核对并提交已暂存变更 [提交说明]'},
  {name:'/git log',description:'查看提交历史 [数量]'},
  {name:'/git branch',description:'查看、切换或创建分支 [create|switch <分支>]'},
  {name:'/git help',description:'显示 /git 子命令说明'},
];

const SCOPE_LABELS={
  unstaged:'未暂存',
  staged:'已暂存',
  untracked:'未跟踪',
  conflict:'冲突',
};

const MAX_LIST_ITEMS=30;
const MAX_COMMIT_FILES=15;
const MAX_STAGE_BATCH=200;

function splitTokens(input){
  const tokens=[];
  let current='',quote='';
  for(let i=0;i<input.length;i++){
    const ch=input[i];
    if(quote){
      if(ch===quote)quote='';
      else current+=ch;
    }else if(ch==='"'||ch==="'"){
      quote=ch;
    }else if(/\s/.test(ch)){
      if(current){tokens.push(current);current='';}
    }else{
      current+=ch;
    }
  }
  if(current)tokens.push(current);
  return tokens;
}

export function manageGit(context,argument=''){
  const {client,ui,state,info,problem,choose}=context;
  const projectId=state.project?.id;
  if(!projectId){
    problem('未找到当前项目');
    return;
  }

  const sanitize=text=>safe(client.safe?client.safe(text):text);
  const clean=text=>sanitize(text).replace(/[\r\n\t]+/g,' ');

  function branchTitle(status){
    if(status.branch)return clean(status.branch);
    if(status.unborn)return '初始分支（尚无提交）';
    return status.detached?'HEAD 游离':'未知分支';
  }

  function formatGroup(title,items,limit=MAX_LIST_ITEMS){
    if(!items?.length)return [];
    const rows=[`${title}（${items.length}）:`];
    for(const item of items.slice(0,limit)){
      const status=item.status?`[${clean(item.status)}] `:'';
      const orig=item.origPath?` <- ${clean(item.origPath)}`:'';
      rows.push(`  ${status}${clean(item.path)}${orig}`);
    }
    if(items.length>limit)rows.push(`  …另有 ${items.length-limit} 项`);
    return rows;
  }

  function formatStatus(status){
    const lines=[
      `分支：${branchTitle(status)}${status.head?`  (${clean(status.head.slice(0,8))})`:''}`,
      `权限：${status.canWrite?'可写（full_access）':'只读（需授予 full_access 才可暂存/提交/切分支）'}`,
    ];
    if(!status.dirty){
      lines.push('工作区干净，没有待处理变更');
      return lines.join('\n');
    }
    lines.push(...formatGroup('冲突文件',status.conflicts));
    lines.push(...formatGroup('已暂存',status.staged));
    lines.push(...formatGroup('未暂存变更',status.changes));
    lines.push(...formatGroup('未跟踪文件',status.untracked));
    if(status.truncated)lines.push('注意：变更条目超过 500 项，部分文件未展示');
    return lines.join('\n');
  }

  async function requireRepo(){
    const status=await client.gitStatus(projectId);
    if(!status?.isRepo){
      info(clean(status?.error||'当前项目不是 Git 仓库'));
      return null;
    }
    return status;
  }

  function ensureWrite(status,actionName){
    if(status.canWrite)return true;
    problem(`当前项目未授予完全访问权限（full_access），无法执行${actionName}`);
    return false;
  }

  function collectDiffTargets(status,scopeFilter=''){
    const list=[];
    if(!scopeFilter||scopeFilter==='conflict')
      for(const item of status.conflicts??[])list.push({path:item.path,scope:'conflict',tag:'冲突'});
    if(!scopeFilter||scopeFilter==='staged')
      for(const item of status.staged??[])list.push({path:item.path,scope:'staged',tag:'已暂存'});
    if(!scopeFilter||scopeFilter==='unstaged')
      for(const item of status.changes??[])list.push({path:item.path,scope:'unstaged',tag:'未暂存'});
    if(!scopeFilter||scopeFilter==='untracked')
      for(const item of status.untracked??[])list.push({path:item.path,scope:'untracked',tag:'未跟踪'});
    return list;
  }

  async function showFileDiff(path,scope){
    const res=await client.gitDiff(projectId,{path,scope});
    const label=SCOPE_LABELS[scope]||scope;
    const safePath=clean(res.path||path);
    if(res.binary){
      info(`${safePath}（${label}）为二进制文件，无法展示文本差异`);
      return;
    }
    if(!res.diff){
      info(`${safePath}（${label}）没有对应的差异`);
      return;
    }
    const text=sanitize(res.diff)+(res.truncated?'\n\n[差异已截断，仅显示部分内容]':'');
    if(ui.terminal){
      await readPanel(ui.terminal,{title:sanitize(`${label} · ${safePath}`),text});
      return;
    }
    info(`${label} · ${safePath}\n${text}`);
  }

  async function handleDiff(tokens){
    let scope='';
    const paths=[];
    for(const token of tokens){
      if(token==='--staged')scope='staged';
      else if(token==='--untracked')scope='untracked';
      else if(token==='--conflict')scope='conflict';
      else paths.push(token);
    }
    if(paths.length){
      await showFileDiff(paths[0],scope||'unstaged');
      return;
    }
    const status=await requireRepo();
    if(!status)return;
    const targets=collectDiffTargets(status,scope);
    if(!targets.length){
      info('没有可查看的差异');
      return;
    }
    if(!ui.interactive){
      const preview=targets.slice(0,20).map(item=>`  [${item.tag}] ${clean(item.path)}`).join('\n');
      info(`请指定文件路径：/git diff [--staged|--untracked|--conflict] <路径>\n${preview}`);
      return;
    }
    const index=await choose('选择要查看差异的文件',targets.map(item=>({
      label:clean(item.path),
      description:item.tag,
    })));
    if(index<0)return;
    await showFileDiff(targets[index].path,targets[index].scope);
  }

  async function handleStage(tokens,unstage=false){
    const status=await requireRepo();
    if(!status)return;
    if(!ensureWrite(status,unstage?'取消暂存':'暂存'))return;

    const allFlag=tokens.includes('--all')||tokens.includes('-A');
    const explicit=tokens.filter(t=>t!=='--all'&&t!=='-A');
    let paths=[];

    if(explicit.length){
      paths=explicit;
    }else if(allFlag){
      const pool=unstage
        ?(status.staged??[]).map(item=>item.path)
        :[...(status.changes??[]),...(status.untracked??[]),...(status.conflicts??[])].map(item=>item.path);
      paths=[...new Set(pool)].slice(0,MAX_STAGE_BATCH);
      if(!paths.length){
        info(unstage?'没有已暂存的文件':'没有可暂存的变更');
        return;
      }
    }else{
      if(!ui.interactive){
        problem(`请指定文件路径，或使用 /git ${unstage?'unstage':'stage'} --all`);
        return;
      }
      const candidates=unstage
        ?(status.staged??[]).map(item=>({path:item.path,tag:'已暂存'}))
        :[
          ...(status.conflicts??[]).map(item=>({path:item.path,tag:'冲突'})),
          ...(status.changes??[]).map(item=>({path:item.path,tag:'未暂存'})),
          ...(status.untracked??[]).map(item=>({path:item.path,tag:'未跟踪'})),
        ];
      if(!candidates.length){
        info(unstage?'没有已暂存的文件':'没有可暂存的变更');
        return;
      }
      const uniquePaths=[...new Set(candidates.map(item=>item.path))].slice(0,MAX_STAGE_BATCH);
      const items=uniquePaths.length>1
        ?[{label:`${unstage?'全部取消暂存':'全部暂存'}（${uniquePaths.length} 个文件）`,all:true},
          ...candidates.map(item=>({label:clean(item.path),description:item.tag,path:item.path}))]
        :candidates.map(item=>({label:clean(item.path),description:item.tag,path:item.path}));
      const index=await choose(unstage?'选择要取消暂存的文件':'选择要暂存的文件',items);
      if(index<0)return;
      paths=items[index].all?uniquePaths:[items[index].path];
    }

    const updated=unstage
      ?await client.gitUnstage(projectId,paths)
      :await client.gitStage(projectId,paths);
    info(`${unstage?'已取消暂存':'已暂存'} ${paths.length} 个文件`);
    info(formatStatus(updated));
  }

  async function handleCommit(tokens){
    const status=await requireRepo();
    if(!status)return;
    if(!ensureWrite(status,'提交'))return;
    if(status.conflicts?.length){
      problem('存在未解决的冲突，请先处理冲突并暂存后再提交');
      return;
    }
    if(status.truncated){
      problem('变更文件数量超过显示上限（500 项），请在外部终端核对后提交');
      return;
    }
    if(!status.staged?.length){
      problem('没有已暂存的更改，请先暂存文件后再提交');
      return;
    }

    let message=tokens.join(' ').trim();
    if(!message){
      const asked=await ui.ask('请输入提交说明（留空取消）');
      message=String(asked??'').trim();
      if(!message){
        info('已取消提交');
        return;
      }
    }

    const fileLines=status.staged.slice(0,MAX_COMMIT_FILES).map(item=>`  [${clean(item.status)}] ${clean(item.path)}`);
    if(status.staged.length>MAX_COMMIT_FILES){
      fileLines.push(`  …另有 ${status.staged.length-MAX_COMMIT_FILES} 个文件`);
    }
    info([
      '提交核对：',
      `分支：${branchTitle(status)}`,
      `已暂存文件（${status.staged.length} 个）：`,
      ...fileLines,
      `提交说明：${clean(message)}`,
    ].join('\n'));

    const confirmed=await choose('确认提交以上已暂存变更？',[
      {label:'取消提交'},
      {label:'确认提交',description:`${status.staged.length} 个已暂存文件`},
    ]);
    if(confirmed!==1){
      info('已取消提交');
      return;
    }

    await client.gitCommit(projectId,{message,expectedState:status.stateToken});
    info(`提交成功：${clean(message.split(/\r?\n/)[0])}`);
  }

  async function handleLog(tokens){
    const status=await requireRepo();
    if(!status)return;
    const rawLimit=tokens[0]?Number(tokens[0]):20;
    const limit=Number.isFinite(rawLimit)?Math.max(1,Math.min(50,Math.floor(rawLimit))):20;
    const res=await client.gitLog(projectId,{limit});
    if(res.empty||!res.commits?.length){
      info('当前分支还没有提交记录');
      return;
    }
    const lines=res.commits.map(c=>`${clean(c.shortHash)}  ${clean(String(c.date??'').slice(0,10))}  ${clean(c.author)}  ${clean(c.subject)}`);
    info(`最近 ${lines.length} 条提交：\n${lines.join('\n')}`);
  }

  async function handleBranch(tokens){
    const status=await requireRepo();
    if(!status)return;

    if(tokens.length){
      if(!ensureWrite(status,'分支操作'))return;
      let action='switch',name=tokens[0];
      if(tokens[0]==='create'||tokens[0]==='switch'){
        action=tokens[0];
        name=tokens[1]??'';
      }
      if(!name){
        problem('请提供分支名称');
        return;
      }
      const updated=await client.gitBranch(projectId,{action,name});
      info(`已${action==='create'?'创建并切换':'切换'}到分支 ${branchTitle(updated)}`);
      return;
    }

    const branches=status.branches??[];
    const rows=branches.length
      ?branches.map(b=>`${b.current?'* ':'  '}${clean(b.name)}${b.sha?`  (${clean(b.sha)})`:''}`)
      :['暂无本地分支（初始仓库）'];
    info(`本地分支：\n${rows.join('\n')}`);

    if(!ui.interactive||!status.canWrite)return;
    const items=[
      ...branches.filter(b=>!b.current).map(b=>({label:`切换到 ${clean(b.name)}`,description:clean(b.sha||''),action:'switch',name:b.name})),
      {label:'+ 新建分支并切换',action:'create'},
      {label:'返回',action:'cancel'},
    ];
    const index=await choose('分支操作',items);
    if(index<0||items[index].action==='cancel')return;
    const picked=items[index];
    let targetName=picked.name;
    if(picked.action==='create'){
      const asked=await ui.ask('请输入新分支名称（留空取消）');
      targetName=String(asked??'').trim();
      if(!targetName){
        info('已取消创建分支');
        return;
      }
    }
    const updated=await client.gitBranch(projectId,{action:picked.action,name:targetName});
    info(`已${picked.action==='create'?'创建并切换':'切换'}到分支 ${branchTitle(updated)}`);
  }

  function showHelp(){
    info([
      '/git                       打开交互管理菜单（非交互模式显示状态）',
      '/git status                查看工作区与暂存区状态',
      '/git diff [--staged|--untracked|--conflict] [路径]  查看差异',
      '/git stage [路径...|--all]  暂存文件',
      '/git unstage [路径...|--all] 取消暂存',
      '/git commit [提交说明]      核对已暂存文件并确认提交',
      '/git log [数量]             查看最近提交记录',
      '/git branch [create|switch <分支>]  查看、创建或切换分支',
    ].join('\n'));
  }

  async function interactiveMenu(){
    let status=await requireRepo();
    if(!status)return;
    info(formatStatus(status));
    while(true){
      const writeHint=status.canWrite?'':'需 full_access 权限';
      const menu=[
        {label:'刷新状态',run:async()=>{status=await requireRepo();if(status)info(formatStatus(status));}},
        {label:'查看差异',run:()=>handleDiff([])},
        {label:'暂存文件',description:writeHint,run:()=>handleStage([],false)},
        {label:'取消暂存',description:writeHint,run:()=>handleStage([],true)},
        {label:'核对并提交',description:writeHint,run:()=>handleCommit([])},
        {label:'提交历史',run:()=>handleLog([])},
        {label:'分支管理',description:writeHint,run:()=>handleBranch([])},
        {label:'返回'},
      ];
      const index=await choose(`Git 管理 · ${branchTitle(status)}`,menu);
      if(index<0||index===menu.length-1)break;
      try{
        await menu[index].run();
        const next=await client.gitStatus(projectId).catch(()=>null);
        if(next?.isRepo)status=next;
      }catch(error){
        problem(clean(error?.message??String(error)));
      }
    }
  }

  return (async()=>{
    const tokens=splitTokens(String(argument??'').trim());
    const sub=(tokens[0]??'').toLowerCase();
    const rest=tokens.slice(1);
    if(!sub){
      if(!ui.interactive){
        const status=await requireRepo();
        if(!status)return;
        info(formatStatus(status));
        info('用法：/git status | diff | stage | unstage | commit | log | branch | help');
        return;
      }
      return interactiveMenu();
    }
    if(sub==='status')return (async()=>{const s=await requireRepo();if(s)info(formatStatus(s));})();
    if(sub==='diff')return handleDiff(rest);
    if(sub==='stage')return handleStage(rest,false);
    if(sub==='unstage')return handleStage(rest,true);
    if(sub==='commit')return handleCommit(rest);
    if(sub==='log')return handleLog(rest);
    if(sub==='branch')return handleBranch(rest);
    if(sub==='help'||sub==='-h'||sub==='--help')return showHelp();
    problem(`未知 /git 子命令：${clean(sub)}，输入 /git help 查看说明`);
  })();
}
