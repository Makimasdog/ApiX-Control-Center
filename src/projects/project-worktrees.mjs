import {createHash, randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {git} from './git.mjs';

const real = realpathSync.native;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
const run = (cwd,...args) => git(cwd,['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],{
  env:{...env,GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:''}, timeout:15000,
});

function outside(parent,path) {
  const rel = relative(parent,path);
  return isAbsolute(rel) || rel==='..' || rel.startsWith('..'+sep);
}

async function repository(path,storage) {
  try {
    if (!isAbsolute(path) || relative(real(path),resolve(path)) || !outside(path,storage)) throw new Error();
    // 内部数据目录只开放本模块分配的工作树，排除任务沙箱与运行状态。
    if (!outside(storage,path) && !/^project-worktree-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(relative(storage,path))) throw new Error();
    const [root,common] = (await run(path,'rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir')).trimEnd().split(/\r?\n/);
    if (relative(real(root),path)) throw new Error();
    return real(common);
  } catch { throw new Error('项目必须是可访问的 Git 工作树根目录'); }
}

async function entries(path) {
  const output = await run(path,'worktree','list','--porcelain','-z').catch(() => {throw new Error('无法读取 Git 工作树');});
  return output.split('\0\0').filter(Boolean).map(record => {
    const [first,...fields] = record.split('\0');
    const path = first.slice('worktree '.length);
    const branch = fields.find(f=>f.startsWith('branch '))?.replace(/^branch refs\/heads\//,'');
    const head = fields.find(f=>f.startsWith('HEAD '))?.slice(5);
    return {key:createHash('sha256').update(path).digest('hex'),path,branch,head,
      locked:fields.some(f=>/^locked( |$)/.test(f)), unavailable:fields.some(f=>/^(bare|prunable)( |$)/.test(f))};
  });
}

export function createProjectWorktrees({project,permissions,dataDir,projectAtDirectory,createProject}) {
  return async (id,body) => {
    const {action,branch,key} = body ?? {};
    const expected = action==='create'?'action,branch':action==='import'?'action,key':'action';
    if (!['list','import','create'].includes(action) || Object.keys(body).sort().join()!==expected) throw new Error('工作树请求无效');
    const {path,name} = project(id);
    const storage = real(dataDir);
    function authorize() {
      if (project(id).path!==path || permissions.get(id).mode!=='full_access') throw new Error('请确认项目目录并授予完全访问权限');
    }
    if (action!=='list') authorize();
    const common = await repository(path,storage);
    if (action==='create') {
      if (typeof branch!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$/.test(branch)) throw new Error('分支名无效');
      await run(path,'check-ref-format','--branch',branch).catch(()=>{throw new Error('分支名无效');});
      const target = join(storage,`project-worktree-${randomUUID()}`);
      authorize();
      await run(path,'worktree','add','-b',branch,'--',target,'HEAD').catch(()=>{throw new Error('无法创建工作树，请检查提交、分支重名和目录权限后刷新');});
      return {path:target};
    }
    const trees = await entries(path);
    async function verify(tree) {
      if (tree.unavailable || relative(await repository(tree.path,storage),common)) throw new Error('工作树不可用');
      return real(tree.path);
    }
    if (action==='import') {
      const tree = trees.find(t=>t.key===key);
      if (!tree) throw new Error('请刷新并选择当前仓库中的工作树');
      const target = await verify(tree);
      authorize();
      return {id:projectAtDirectory(target)?.id ?? createProject({path:target,name:`${name} · ${tree.branch || tree.head?.slice(0,8)}`})};
    }
    for (const tree of trees) {
      try {
        const target = await verify(tree);
        tree.projectId = projectAtDirectory(target)?.id;
        tree.dirty = Boolean(await run(target,'status','--porcelain=v1','-z','--untracked-files=normal','--ignore-submodules=none'));
      } catch { tree.unavailable = true; }
    }
    return {trees,canWrite:permissions.get(id).mode==='full_access'};
  };
}
