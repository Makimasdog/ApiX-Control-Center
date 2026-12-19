import {appendFileSync,readFileSync,mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';

const [flag,value]=process.argv.slice(2);
const cwd=process.cwd();
assert.equal(readFileSync(join(homedir(),'fixture-project'),'utf8'),cwd);
assert.equal(process.env.APIX_OWNER_TOKEN,undefined);
const root=join(homedir(),'.omp/agent/sessions/project');
mkdirSync(root,{recursive:true});
let file,id;
if (flag==='--session-id') {
  assert.match(value,/^[a-f0-9-]{36}$/);
  id=value;
  file=join(root,id+'.jsonl');
  appendFileSync(file,JSON.stringify({type:'session',cwd,id})+'\n',{flag:'wx'});
} else if (flag==='--resume') {
  file=value;
  const header=JSON.parse(readFileSync(file,'utf8').split('\n')[0]);
  assert.equal(header.cwd,cwd);
  id=header.id;
} else if (flag) throw new Error('Unexpected invocation');
process.stdout.write(`READY ${process.pid} ${flag??'new'} ${id??''}\n`);
for await (const line of createInterface({input:process.stdin,terminal:false})) {
  if (line==='/exit') process.exit(0);
  const reply=`REPLY ${process.pid} ${line}`;
  if (file) for (const [role,text] of [['user',line],['assistant',reply]]) {
    appendFileSync(file,JSON.stringify({type:'message',message:{role,content:[{type:'text',text}]}})+'\n');
  }
  process.stdout.write(reply+'\n');
}
