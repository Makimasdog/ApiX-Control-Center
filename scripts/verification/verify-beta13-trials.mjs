import {spawnSync} from 'node:child_process';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=dirname(fileURLToPath(import.meta.url));
const jobs=[
  ['verify-beta13-autonomy.mjs',{APIX_VERIFY_PORT_RANGE:'19500-19509'}],
  ['verify-beta13-hub.mjs',{APIX_VERIFY_PORT_RANGE:'19510-19514'}],
  ['verify-beta13-team-plan.mjs',{APIX_VERIFY_PORT:'19515'}],
  ['verify-beta13-team-relay.mjs',{APIX_VERIFY_PORT:'19516'}],
  ['verify-beta13-integration.mjs',{APIX_VERIFY_PORT_RANGE:'19517-19519'}],
  ['verify-beta13-rework-ui.mjs',{APIX_VERIFY_PORT_RANGE:'19517-19519'}],
  ['verify-beta13-round2-wizard.mjs',{APIX_VERIFY_PORT_RANGE:'19517-19519'}],
];
for(const [script,ports] of jobs){
  const started=Date.now();
  const result=spawnSync(process.execPath,[join(root,script)],{stdio:'inherit',env:{...process.env,...ports}});
  console.log(script+' 耗时 '+(Date.now()-started)+'ms');
  if(result.status!==0){
    console.error(script+' 未通过，退出码 '+(result.status??result.signal));
    process.exit(result.status||1);
  }
}
