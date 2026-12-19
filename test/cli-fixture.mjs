import {join,resolve,dirname} from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {cliIds} from '../src/agents/cli-history.mjs';
import {startDeliveryFixture} from './delivery-fixture.mjs';

export function cliFixture() {
  const runtimeEntries=Object.fromEntries(cliIds.map(name=>['APIX_'+name.toUpperCase()+'_ENTRY',resolve('test/fake-interactive.mjs')]));
  const serverEnv={APIX_OWNER_TOKEN_REQUIRED:'1'};
  return startDeliveryFixture({startupMs:35000,runtimeEntries,serverEnv,setup(cwd){
    const home=join(dirname(cwd),'home');
    Object.assign(serverEnv,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home});
    const root=join(home,'.omp/agent/sessions/project');
    mkdirSync(root,{recursive:true});
    writeFileSync(join(home,'fixture-project'),cwd);
    for (const [name,path] of [['demo',cwd],['foreign',home]]) {
      writeFileSync(join(root,name+'.jsonl'),[
        {type:'session',cwd:path,id:randomUUID()},
        {type:'message',message:{role:'user',content:'历史消息 '+name}},
        {type:'message',message:{role:'assistant',content:'历史回复 '+name}},
      ].map(row=>JSON.stringify(row)).join('\n')+'\n');
    }
  }});
}
if (import.meta.main) {
  const app=await cliFixture();
  process.stdout.write(`本地假 CLI ${app.origin} · 项目 ${app.projectId}\n请使用本进程的 APIX_OWNER_TOKEN 登录。Ctrl+C 关闭并删除夹具。\n`);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>void app.close());
}
