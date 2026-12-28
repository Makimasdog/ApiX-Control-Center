import {writeFileSync} from 'node:fs';

if (process.argv.includes('--bare') || process.argv.includes('--no-tools')) {
  process.stdin.once('data',data=>{
    if (!String(data).includes('APIX_PLANNING_CLAIM_JSON')) throw new Error('非规划请求');
    writeFileSync('started',String(process.pid));
    if (String(data).includes('需要澄清的分歧')) throw new Error('不能复用中断提案');
    if (process.argv.includes('--bare') && process.cwd().endsWith('-0')) {
      process.stdout.write(JSON.stringify({type:'result',result:JSON.stringify({claims:[],decline:'恢复后重新讨论'})})+'\n');
      return;
    }
    setTimeout(()=>process.exit(1),45000);
  });
}
