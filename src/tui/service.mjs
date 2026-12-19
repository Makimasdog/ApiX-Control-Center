import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,openSync,closeSync,unlinkSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DEFAULT_PORT,dataDirectory} from './client.mjs';

async function ready(client){
  const result=await client.probe();
  if(result.up)return true;
  if(result.code!=='ECONNREFUSED')throw new Error(`${client.origin} 未返回有效的 ApiX 响应，已取消启动`);
  return false;
}

export async function ensureService({root,port,client,notice,env=process.env,instance}){
  if(await ready(client))return {started:false};
  if(port!==DEFAULT_PORT&&(!instance||instance!==env.APIX_DATA_DIR))throw new Error(`无法连接 ${client.origin}，请确认桌面端或本机服务已启动`);
  const child=await startLocalServer({root,port,client,notice,env});
  return {started:Boolean(child)};
}

// 只对拒绝连接的默认端口或已识别的独立开发实例启动。探测超时、身份验证失败和端口冲突均不能触发第二个服务。
export async function startLocalServer({root,port,client,notice,env}){
  const entry=join(root,'server.mjs');
  if(!existsSync(entry)||!existsSync(join(root,'dist/src/assistant/assistant-loop.js')))
    throw new Error('缺少 ApiX 服务构建产物，请先在 ApiX 根目录执行 npm run build');
  const directory=resolve(dataDirectory(env));
  mkdirSync(directory,{recursive:true});
  const lock=join(directory,`tui-server-${port}.lock`);
  const deadline=Date.now()+30000;
  let child,failed=false,owned=false;
  try{
    while(Date.now()<deadline){
      if(await ready(client))return child;
      if(failed||child?.exitCode!=null||child?.signalCode)throw new Error('ApiX 服务启动失败，请在安装目录运行 node server.mjs 检查');
      if(!child){
        try{
          closeSync(openSync(lock,'wx',0o600));
          owned=true;
        }catch(error){
          if(error.code!=='EEXIST')throw error;
          try{
            if(Date.now()-statSync(lock).mtimeMs>120000)unlinkSync(lock);
          }catch(e){if(e.code!=='ENOENT')throw e;}
          await delay(150);
          continue;
        }
        if(await ready(client))return;
        notice(`启动本机 ApiX 服务（端口 ${port}）…`);
        child=spawn(process.execPath,[entry],{cwd:root,env:{...env,APIX_DATA_DIR:directory,PORT:String(port)},
          detached:true,stdio:'ignore',windowsHide:true});
        child.once('error',()=>{
          failed=true;
        });
        child.unref();
      }
      await delay(150);
    }
    throw new Error('等待 ApiX 服务启动超时');
  }finally{
    if(owned)unlinkSync(lock);
  }
}
