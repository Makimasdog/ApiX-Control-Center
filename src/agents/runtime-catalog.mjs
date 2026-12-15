import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { externalAgents, scanExternalAgents } from '../../agent-discovery.mjs';
import { projectIo } from '../../dist/src/projects/project-io.js';
import { createRuntimeAdapters } from '../../dist/src/agents/runtime-adapters.js';

export async function discoverRuntimeCatalog() {
  // ===== CLI 路径缓存 =====
  // 缓存可执行文件路径（pi/codex/claude 等），每 10 秒刷新一次
  const executableCache = new Map();
  let executableRefresh;
  function refreshExecutables(){
    if(executableRefresh)return executableRefresh;
    executableRefresh=projectIo('executablesOnPath',[['pi','codex','claude','gemini','opencode','kimi','omp','amp','agy','bun','git'],process.env.PATH??process.env.Path??'',process.env.LOCALAPPDATA]).then(entries=>{
      for(const [name,path] of entries)executableCache.set(name,{path,until:Date.now()+10000});
    }).catch(error=>{for(const cached of executableCache.values())cached.until=Date.now()+10000;throw error;}).finally(()=>{executableRefresh=null;});
    return executableRefresh;
  }
  function findExecutable(name) {
    const cached=executableCache.get(name);
    if(!cached||cached.until<=Date.now())void refreshExecutables().catch(()=>process.stderr.write('CLI 路径刷新失败，请重新扫描。\n'));
    return cached?.path??null;
  }
  await refreshExecutables();

  return function createRuntimeCatalog(store, acpProviders, ensureRuntimeIdentities) {
    const runtimeAdapters = createRuntimeAdapters(store, findExecutable);
    function commandFor(runtime) {
      return runtimeAdapters.command(runtime);
    }

    function piShellEnvironment(env) {
      if(process.platform!=='win32')return env;
      const git=findExecutable('git');
      const bash=git?resolve(dirname(git),'..','bin','bash.exe'):null;
      if(!bash || !existsSync(bash))return env;
      const key=Object.keys(env).find(k=>k.toLowerCase()==='path') ?? 'PATH';
      return {...env,[key]:dirname(bash)+';'+(env[key] ?? '')};
    }

    function runtimes() {
      const managed = runtimeAdapters.catalog();
      return [...managed, ...externalAgents().filter(a => !managed.some(m => m.id === a.id))];
    }
    async function scanRuntimes() {
      await Promise.all([refreshExecutables(),scanExternalAgents()]);
      ensureRuntimeIdentities();
      return runtimes();
    }
    function runtimeExecutor(runtime){const command=commandFor(runtime);if(!command)throw new Error('运行时不可用');return [command.executable,...command.prefix].filter(path=>existsSync(path)).map(path=>{const stat=statSync(path);return {path,size:stat.size,mtime:stat.mtimeMs};});}
    /**
     * acpExecutor - ACP 运行的受信执行面指纹：命令、参数与非密钥环境。
     * 这份指纹进入既有 run 绑定快照，运行中改动 provider 会让 guard 判定配置漂移并停止，
     * 不允许热替换 ACP 代理。
     */
    function acpExecutor(employeeId){
      const p=employeeId?acpProviders.get(employeeId):null;
      if(!p)throw new Error('此员工尚未配置 ACP 代理');
      const files=[p.command,...p.args].filter(v=>existsSync(v)).map(v=>{const stat=statSync(v);return {path:v,size:stat.size,mtime:stat.mtimeMs};});
      return {command:p.command,args:p.args,env:Object.keys(p.env).sort().map(k=>k+'='+p.env[k]),files,version:p.version??0};
    }
    function registerRuntimeAdapter(input) {
      const adapter = runtimeAdapters.register(input);
      ensureRuntimeIdentities();
      return adapter;
    }

    return { commandFor, piShellEnvironment, runtimes, scanRuntimes, runtimeAdapters, runtimeExecutor, acpExecutor, registerRuntimeAdapter };
  };
}
