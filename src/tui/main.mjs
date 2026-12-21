#!/usr/bin/env node
import {readFileSync,readdirSync,realpathSync,existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createView} from './view.mjs';
import {DEFAULT_PORT,createClient,redactSecrets,dataDirectory} from './client.mjs';
import {ensureService} from './service.mjs';
import {createApp} from './app.mjs';
import {jsonStream} from './json-stream.mjs';

const HERE=dirname(fileURLToPath(import.meta.url));
export const ROOT=dirname(dirname(HERE));

const VALUE_FLAGS=new Set(['--port','--use','-p','--model','--agent','--team','--output-format']);

function readVersion(){
  try{
    return JSON.parse(readFileSync(join(ROOT,'package.json'),'utf8')).version??'0.0.0';
  }catch{return '0.0.0';}
}

export const USAGE=`用法: apix [选项] [问题]

不带选项直接执行时，会在当前目录对应的项目里打开对话循环。

选项:
  -p, --port <端口>     连接本机 ApiX 服务的端口（默认 ${DEFAULT_PORT}，也可用 APIX_PORT）
      --use <端口>      验证并记住本机端口后退出，不创建项目或会话
      --sessions        管理当前项目的会话，不预先新建对话
      --output-format stream-json   单次提问按行输出事件，最后一行 result 为正式结果
      --usage           查看最近会话用量后退出，可配合 --resume <id>
  -c, --continue        继续当前项目最近的会话
      --resume [id]     恢复指定会话；不带 id 时从当前项目的会话中选择
      --model <模型ID>  为本次会话指定模型
      --agent <名称>    为本次会话指定助手身份（Bot）
      --team <模式>     协作模式：solo | manager | hybrid
  -h, --help            显示本说明
  -v, --version         显示版本

对话中可用命令: /help /new /resume /sessions /model /providers /context /diff /git /clear /agent /team /skills /compact /status /usage /recover /stop /tools /permissions /keys /queue /exit
单独输入 / 会用选择菜单列出全部命令。

环境变量:
  APIX_PORT            默认端口（--port 优先）
  APIX_DATA_DIR        数据目录，默认 ~/.apix-agent-os
  APIX_OWNER_TOKEN     本机访问令牌；不设置时读取数据目录下的 owner-access.json
`;

export function parseArgs(argv){
  const options={continue:false,resume:undefined,model:'',agent:'',team:'',port:null,prompt:'',help:false,version:false};
  const words=[];
  for(let index=0;index<argv.length;index++){
    const token=String(argv[index]);
    if(token==='--'){
      words.push(...argv.slice(index+1).map(String));
      break;
    }
    if(token==='-h'||token==='--help'){
      options.help=true;
      continue;
    }
    if(token==='-v'||token==='--version'){
      options.version=true;
      continue;
    }
    if(token==='--sessions'||token==='--usage'){
      if(options.report)return {error:'--sessions 和 --usage 只能选择一项'};
      options.report=token.slice(2);continue;
    }
    if(token==='-c'||token==='--continue'){
      options.continue=true;
      continue;
    }
    if(token==='--resume'){
      const next=argv[index+1];
      if(next!==undefined&&!String(next).startsWith('-')){
        options.resume=String(next);
        index++;
      }
      else options.resume=true;
      continue;
    }
    if(VALUE_FLAGS.has(token)){
      const value=argv[index+1];
      if(value===undefined||String(value).startsWith('-'))return {error:`选项 ${token} 缺少参数值`};
      index++;
      const text=String(value).trim();
      if(!text)return {error:`选项 ${token} 缺少参数值`};
      if(token==='--port'||token==='-p'||token==='--use'){
        if(token==='--use'){
          if(argv.length!==2)return {error:'请单独使用 apix --use <端口>'};
          options.remember=true;
        }
        const port=/^\d+$/.test(text)?Number(text):NaN;
        if(!Number.isInteger(port)||port<1||port>65535)return {error:`端口无效：${text}`};
        options.port=port;
      }else if(token==='--output-format'){
        if(text!=='stream-json')return {error:'--output-format 仅支持 stream-json'};
        options.streamJson=true;
      }else if(token==='--model')options.model=text;
      else if(token==='--agent')options.agent=text;
      else if(token==='--team')options.team=text;

      continue;
    }
    if(token.startsWith('-')&&token!=='-')return {error:`未知选项：${token}`};
    if(token.trim())words.push(token.trim());
  }
  options.prompt=words.join(' ');
  if(options.streamJson&&(!options.prompt||options.report||options.resume===true))
    return {error:'stream-json 需要单次提问，恢复时请提供会话 ID 或使用 -c'};
  if(options.report&&(options.prompt||options.model||options.team||options.agent||options.continue||
    (options.resume!==undefined&&(options.report!=='usage'||typeof options.resume!=='string'||!options.resume))))
    return {error:'管理和用量命令请单独使用，仅 --usage 可附带 --resume <id>'};
  if(options.continue&&options.resume!==undefined)return {error:'-c 与 --resume 只能指定一个'};
  return {options};
}

export function resolvePort(options,env=process.env){
  if(options.port)return options.port;
  if(env.APIX_PORT===undefined){
    try{
      const port=JSON.parse(readFileSync(join(dataDirectory(env),'tui-port.json'),'utf8')).port;
      if(Number.isInteger(port)&&port>0&&port<=65535)return port;
    }catch{/* 首次启动或本机偏好不可读 */}
    return DEFAULT_PORT;
  }
  const value=env.APIX_PORT;
  if(!/^\d+$/.test(value)||Number(value)<1||Number(value)>65535)throw new Error('APIX_PORT 端口无效');
  return Number(value);
}

// 只识别安装工作树自己已有的隔离实例，绝不从启动目录查找凭据。
export function instanceDirectory(root,port,env=process.env){
  if(env.APIX_DATA_DIR||port===DEFAULT_PORT||basename(dirname(root))!=='worktrees'||basename(dirname(dirname(root)))!=='.agents')return;
  const directory=resolve(root,'../../runtime/apix-tui-'+port);
  if(existsSync(join(directory,'apix.sqlite'))&&existsSync(join(directory,'owner-access.json')))return directory;
}

async function main(){
  const parsed=parseArgs(process.argv.slice(2));
  if(parsed.error){
    process.stderr.write(`apix: ${redactSecrets(parsed.error)}\n\n${USAGE}`);
    return 2;
  }
  const options=parsed.options;
  if(options.help){
    process.stdout.write(USAGE);
    return 0;
  }
  if(options.version){
    process.stdout.write(`apix ${readVersion()}\n`);
    return 0;
  }

  const port=resolvePort(options);
  const preferences=dataDirectory();
  const instance=instanceDirectory(ROOT,port);
  if(instance)process.env.APIX_DATA_DIR=instance;
  const version=readVersion();
  const view=options.streamJson?jsonStream():createView();
  let code=1;
  const client=createClient({port});
  const safe=client.safe;
  const ui={...view,
    line:(role,text)=>view.line(role,safe(text)),delta:text=>view.delta(safe(text)),preview:text=>view.preview(safe(text)),
    streamStatus:data=>view.streamStatus?.(data?.tool?{...data,tool:safe(data.tool)}:data),
    header:data=>view.header(Object.fromEntries(Object.entries(data).map(([k,v])=>[k,safe(v)]))),
    choose:(title,items)=>view.choose(safe(title),items.map(item=>({label:safe(item.label),description:safe(item.description)}))),
  };
  try{
    if(options.remember){
      const data=await client.get('/api/agent-providers');
      if(!Array.isArray(data?.providers))throw Error('端口未返回有效的 ApiX 配置，未更改偏好');
      mkdirSync(preferences,{recursive:true});
      writeFileSync(join(preferences,'tui-port.json'),JSON.stringify({port}),{mode:0o600});
      ui.line('info','已记住本机端口 '+port+'。下次运行 apix 生效，--port 和 APIX_PORT 优先。');
      return 0;
    }
    // 只在进入交互对话时滚出旧屏。保留 PowerShell 回滚缓冲，避免清除历史或嵌套备用屏。
    if(view.interactive&&!options.prompt&&!options.report&&process.env.TERM!=='dumb'){
      process.stdout.write('\r\n'.repeat(process.stdout.rows||24)+'\x1b[H');
    }
    const service=await ensureService({root:ROOT,port,client,instance,notice:text=>ui.line('info',text)});
    let alternative;
    if(view.interactive&&!options.prompt&&port===DEFAULT_PORT&&!process.env.APIX_DATA_DIR&&basename(dirname(ROOT))==='worktrees'){
      try{
        const ports=readdirSync(resolve(ROOT,'../../runtime')).map(name=>Number(/^apix-tui-(\d+)$/.exec(name)?.[1]));
        alternative=ports.find(p=>p>0&&p<=65535&&instanceDirectory(ROOT,p));
      }catch{/* 独立安装可没有开发实例 */}
    }
    const app=createApp({client,ui,version,port,options:{...options,alternative,started:service.started}});
    code=await app.start();
    return code;
  }catch(error){
    ui.line('error',error.message);
    return 1;
  }finally{ui.close(code);if(instance)delete process.env.APIX_DATA_DIR;}
}

function invokedDirectly(){
  const entry=process.argv[1];
  if(!entry)return false;
  const self=fileURLToPath(import.meta.url);
  try{
    return realpathSync.native(resolve(entry))===realpathSync.native(self);
  }
  catch{return resolve(entry)===self;}
}

if(invokedDirectly()){
  main().then(code=>{
    process.exitCode=code;
  },error=>{
    process.stderr.write(`apix: ${redactSecrets(error?.message??String(error))}\n`);
    process.exitCode=1;
  });
}

export {main};
