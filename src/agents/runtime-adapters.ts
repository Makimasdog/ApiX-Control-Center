import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Store, AgentCapabilities } from '../coordination/contracts.js';
import { object, text } from '../coordination/contracts.js';

import {ensureModuleSchema} from '../infrastructure/schema.js';

export interface Command { executable: string; prefix: string[]; protocol?: 'acp' | 'amp' }
interface CustomAdapter { id: string; name: string; executable: string; args_json: string; format: 'plain' | 'jsonl'; mailbox: number }
const builtins = [
  {id:'pi',name:'Pi CLI',stateSource:'Pi RPC'},
  {id:'codex',name:'Codex CLI',stateSource:'Codex JSONL'},
  {id:'claude',name:'Claude Code',stateSource:'Claude stream-json'},
  {id:'gemini',name:'Gemini CLI',stateSource:'Gemini stream-json'},
  {id:'opencode',name:'OpenCode',stateSource:'OpenCode JSON'},
  {id:'kimi',name:'Kimi Code',stateSource:'Kimi stream-json'},
];
const external = [
  {id:'omp',name:'Oh My Pi (OMP)',stateSource:'OMP ACP'},
  {id:'antigravity',name:'Antigravity CLI',stateSource:'agy ACP'},
  {id:'amp',name:'Amp',stateSource:'Amp CLI · 仅全自动，未提供用量'},
];
const npmPackages: Record<string,string[]> = {amp:['@sourcegraph/amp','@ampcode/cli'],pi:['@earendil-works/pi-coding-agent','@mariozechner/pi-coding-agent'],codex:['@openai/codex'],claude:['@anthropic-ai/claude-code'],gemini:['@google/gemini-cli'],opencode:['opencode-ai']};

function executableCommand(path: string): Command {
  return /\.[cm]?js$/i.test(path) ? {executable:process.execPath,prefix:[path]} : {executable:path,prefix:[]};
}

function entryCommand(path: string): Command | null {
  try { return isAbsolute(path) && !/\.(cmd|bat|ps1)$/i.test(path) && statSync(path).isFile() ? executableCommand(path) : null; }
  catch { return null; }
}

function npmShimCommand(id: string, shim: string): Command | null {
  for (const packageName of npmPackages[id] ?? []) {
    const packageDir = join(dirname(shim),'node_modules',packageName);
    try {
      const manifest = JSON.parse(readFileSync(join(packageDir,'package.json'),'utf8')) as {bin?:string|Record<string,string>};
      const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[id];
      if (!bin || isAbsolute(bin)) continue;
      const entry = resolve(packageDir,bin);
      if (!entry.startsWith(resolve(packageDir) + sep) || !['.exe','.js','.mjs','.cjs'].includes(extname(entry).toLowerCase())) continue;
      const command=entryCommand(entry);if(command)return command;
    } catch { /* Try the other official package name. */ }
  }
  return null;
}
export function createRuntimeAdapters(store: Store, findExecutable: (name: string) => string | null) {
  const { db, row, rows } = store;
  ensureModuleSchema(db, "agents-runtime-adapters");
  if(!rows<{name:string}>('PRAGMA table_info(apix_adapters)').some(c=>c.name==='mailbox')) db.exec('ALTER TABLE apix_adapters ADD COLUMN mailbox INTEGER NOT NULL DEFAULT 0');
  function externalCommand(id:string):Command|null {
    const override=process.env['APIX_'+id.toUpperCase()+'_ENTRY'];
    const path=override || findExecutable(id==='antigravity'?'agy':id);
    if(override || process.platform!=='win32')return path ? entryCommand(path) : null;
    if(path && /\.exe$/i.test(path))return entryCommand(path);
    if(id==='antigravity'){
      const local=process.env.LOCALAPPDATA;
      if(!local || !isAbsolute(local))return null;
      return entryCommand(join(local,'agy','bin','agy.exe')) ?? entryCommand(join(local,'magpie-agy-cli','agy.exe'));
    }
    if(!path || !/\.cmd$/i.test(path))return null;
    if(id==='amp')return npmShimCommand(id,path);
    // 从固定格式的 OMP 启动器解析 Bun 和脚本路径，不直接执行批处理。
    try {
      const shim=readFileSync(path,'utf8');
      const match=/^"(.+\\bun\.exe)" "%~dp0(\.omp-runtime\\\d+(?:\.\d+)*\\package\\dist\\cli\.js)" %\*\r?$/im.exec(shim);
      if(match){
        const bun=entryCommand(match[1]!);
        const script=join(dirname(path),match[2]!);
        if(bun && entryCommand(script))return {executable:bun.executable,prefix:[script]};
      }
      const pkg=join(dirname(path),'node_modules','@oh-my-pi','coding-agent','dist','cli.js');
      const bun=findExecutable('bun');
      if(bun && /\.exe$/i.test(bun) && entryCommand(bun) && entryCommand(pkg))return {executable:bun,prefix:[pkg]};
    }catch{/* 无法识别的启动器保持不可用。 */}
    return null;
  }
  function command(id: string): Command | null {
    const isExternal=external.some(agent=>agent.id===id);
    const env = process.env[`APIX_${id.toUpperCase()}_ENTRY`];
    if (env && !isExternal) return entryCommand(env);
    const custom = row<CustomAdapter>('SELECT * FROM apix_adapters WHERE id=?',id);
    if (custom) return existsSync(custom.executable) ? { executable: custom.executable, prefix: JSON.parse(custom.args_json) as string[] } : null;
    if(isExternal){
      const cmd=externalCommand(id);
      if(!cmd)return null;
      if(id==='amp')return {...cmd,protocol:'amp'};
      return {executable:cmd.executable,prefix:[...cmd.prefix,...(id==='omp'?['--mode','acp']:['acp'])],protocol:'acp'};
    }
    const found = findExecutable(id);
    if (found && (process.platform !== 'win32' || !/\.cmd$/i.test(found))) return {executable:found,prefix:[]};
    const npmEntry = found ? npmShimCommand(id,found) : null;
    if (npmEntry) return npmEntry;
    const desktop = id === 'codex' && process.platform === 'win32' ? findExecutable('codex:desktop') : null;
    return desktop ? entryCommand(desktop) : null;
  }
  function catalog(): AgentCapabilities[] {
    const custom=rows<CustomAdapter>('SELECT * FROM apix_adapters');
    return [...builtins,...external.filter(agent=>!custom.some(c=>c.id===agent.id)),
      ...custom.map(c=>({id:c.id,name:c.name,stateSource:`自定义适配器 · ${c.format}`,mailbox:c.mailbox===1}))]
      .map(c=>({...c,mailbox:'mailbox' in c && c.mailbox===true,available:!!command(c.id),managed:true,observable:true,cancellable:true,resumable:false}));
  }
  function register(input: unknown) {
    const v = object(input); const id = text(v.id,50);
    if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('适配器 ID 须以小写英文字母开头，只能包含小写字母、数字和连字符（-），最多 50 字符，例如 qoder-cli');
    const builtin = builtins.find(b=>b.id===id) ?? (!row('SELECT id FROM apix_adapters WHERE id=?',id) && external.find(b=>b.id===id));
    if (builtin) throw new Error(`${builtin.name}（${id}）已有内置适配器，无需重复注册。安装后，ApiX 可在对话中自动委派。若未发现，请检查 CLI 安装和路径，再到“子代理与任务”点击“重新扫描”。ApiX 自身不依赖这些可选 CLI。`);
    const name = text(v.name,100); const executable = text(v.executable,1000);
    if (!isAbsolute(executable) || !existsSync(executable) || /\.(cmd|bat|ps1)$/i.test(executable)) throw new Error('请选择已存在的可执行文件；脚本请通过 node.exe 等解释器和参数启动');
    if (!Array.isArray(v.args) || v.args.some(a=>typeof a!=='string') || v.args.length>30) throw new Error('参数必须为字符串数组');
    if (!['plain','jsonl'].includes(String(v.format))) throw new Error('输出格式应为 plain 或 jsonl');
    if(v.mailbox!==undefined && typeof v.mailbox!=='boolean') throw new Error('mailbox 支持声明必须为布尔值');
    if (row("SELECT id FROM tasks WHERE runtime=? AND status IN ('awaiting_approval','queued','running','stopping','unknown') LIMIT 1", id)) throw new Error('适配器有待处理任务，不能更换执行命令');
    db.prepare('INSERT INTO apix_adapters VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,executable=excluded.executable,args_json=excluded.args_json,format=excluded.format,mailbox=excluded.mailbox').run(id,name,executable,JSON.stringify(v.args),String(v.format),v.mailbox===true?1:0);
    return catalog().find(c=>c.id===id);
  }
  function args(id: string, fullAccess: boolean, skipGit: boolean): string[] {
    if (id==='amp' && !row('SELECT id FROM apix_adapters WHERE id=?',id))return ['--execute'];
    if (id === 'pi') return ['--mode','rpc','--no-session','--no-extensions'];
    if (id === 'codex') return ['exec','--json','--ephemeral',...(fullAccess ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox','workspace-write']),...(skipGit ? ['--skip-git-repo-check'] : []),'-'];
    if (id === 'claude') return ['-p','--output-format','stream-json','--verbose',...(fullAccess ? ['--dangerously-skip-permissions'] : ['--permission-mode','dontAsk','--allowedTools','Read,Glob,Grep,Edit,Write,Bash'])];
    if (id === 'gemini') return ['--output-format','stream-json',...(fullAccess ? ['--yolo'] : ['--approval-mode','auto_edit'])];
    if (id === 'opencode') return ['run','--format','json'];
    if (id === 'kimi') return ['--print','--output-format=stream-json'];
    return [];
  }
  function format(id: string) { return row<CustomAdapter>('SELECT * FROM apix_adapters WHERE id=?',id)?.format ?? (id==='amp'?'plain':'jsonl'); }
  function supportsModel(id:string){return ['pi','codex','claude'].includes(id);}
  function modelArgs(id:string,model:string){if(!model)return [];if(!supportsModel(id))throw new Error('当前适配器尚未验证显式模型选择，不能依据声明费率自动路由');return ['--model',model];}
  function interactive(id:string):Command|null {
    if (![...builtins,...external].some(item=>item.id===id) || row('SELECT id FROM apix_adapters WHERE id=?',id)) return null;
    const cmd=external.some(item=>item.id===id) ? externalCommand(id) : command(id);
    if (!cmd || !isAbsolute(cmd.executable) || /\.(cmd|bat|ps1)$/i.test(cmd.executable)) return null;
    return cmd;
  }
  return { interactive, command, catalog, register, args, modelArgs,supportsModel,format };
}
