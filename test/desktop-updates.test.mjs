import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startDeliveryFixture } from './delivery-fixture.mjs';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createDesktopUpdate, installIds, prepareInstaller } from '../src/infrastructure/desktop-updates.mjs';
import { OFFICIAL_RELEASES_URL as web } from '../src/infrastructure/app-updates.mjs';

test('外部直聊和 OMP 排队、运行、停止期间阻止更新，结束后解除', async t => {
  const h = await startDeliveryFixture({startupMs:45000});
  const db = new DatabaseSync(resolve(h.dir,'data','apix.sqlite'));
  t.after(async()=>{ db.close(); await h.close(); });
  db.prepare(`INSERT INTO external_chat_threads(id,project_id,agent_id,title,native_session_id,session_dir,created_at,updated_at)
    VALUES('update-thread',?,'fixture','test','fixture','','','')`).run(h.projectId);
  db.prepare(`INSERT INTO external_chat_turns(id,thread_id,project_id,agent_id,runtime,prompt,status,permission_mode,
    manager_version,employee_version,prompt_hash,created_at,updated_at)
    VALUES('update-turn','update-thread',?,'fixture','pi','','completed','read_only',1,1,'','','')`).run(h.projectId);
  for (const runtime of ['omp','pi']) {
    for (const status of ['queued','running','stopping','completed']) {
      db.prepare("UPDATE external_chat_turns SET runtime=?,status=? WHERE id='update-turn'").run(runtime,status);
      assert.deepEqual(await h.request('/api/app-update-activity'),{tasks:status!=='completed',terminals:false},`${runtime} ${status}`);
    }
  }
});

const api = 'https://api.github.com/repos/Makimasdog/ApiX-Control-Center/releases';
const next = '0.6.0-beta.10';
const sha = createHash('sha256').update('fixture').digest('hex');
function fixture(t, version = next) {
  const temp = mkdtempSync(resolve('.tmp-update-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const name = `ApiX-Setup-${version}-x64.exe`;
  const asset = { id: 42, url: `${api}/assets/42`, name, size: 7, digest: `sha256:${sha}`,
    browser_download_url: `${web}/download/v${version}/${name}` };
  const release = { tag_name: `v${version}`, html_url: `${web}/tag/v${version}`, draft: false,
    prerelease: version.includes('beta'), assets: [asset] };
  const state = { temp, asset, release, calls: [], events: [], tokens: 0, tasks: false, terminals: false, clean: true,
    confirmed: true, body: 'fixture', location: 'https://release-assets.githubusercontent.com/file?sig=private' };
  state.update = createDesktopUpdate({ temp, currentVersion: release.prerelease ? '0.6.0-beta.2' : '0.5.0',
    credential: async () => { state.tokens++; return 'secret'; },
    request: async (url, options) => {
      state.calls.push({url, options});
      if (url === api + '?per_page=20') return Response.json([release]);
      if (url === api + '/assets/42') return Response.redirect(state.location);
      if (url === state.location) return new Response(state.body, {status:state.status ?? 200});
      throw new Error('secret');
    },
    activity: async () => ({ tasks: state.tasks, terminals: state.terminals }), clean: () => state.clean,
    confirm: () => state.confirmed, progress: text => state.events.push(text),
    prepare: async input => {
      state.prepared = { ...input, body: readFileSync(input.file, 'utf8') };
      state.events.push('ready');
      if (state.failed) throw new Error('secret');
      if (state.late) state.tasks = true;
      return async proceed => state.events.push(proceed ? 'install' : 'cancel');
    }, quit: () => state.events.push('quit'),
  });
  return state;
}

test('Windows PowerShell 隔离验证文件锁、等待退出、两种安装范围与取消', {skip:process.platform!=='win32'}, async t => {
  const root=mkdtempSync(resolve('.tmp-update-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const scope of ['currentuser','allusers','cancel','tamper']) {
    const file=resolve(mkdtempSync(resolve(root,'中文 空格-')),'fixture.txt');
    writeFileSync(file,scope==='tamper'?'changed':'fixture');
    const log=resolve(root,scope);
    let ended;
    const ready=prepareInstaller({file,sha,version:next,channel:'beta'},(bin,args,options)=>{
      const script=Buffer.from(args.pop(),'base64').toString('utf16le');
      const isolated=script.replace(/\$parent = Get-Process[\s\S]*?if \(\$user -and/,`
        $parent = New-Object PSObject
        $parent | Add-Member ScriptMethod WaitForExit { [IO.File]::AppendAllText($env:LOG,'exit '); return $true }
        $key = New-Object PSObject
        $key | Add-Member ScriptMethod GetValue { return $env:UPDATE_DIR }
        $key | Add-Member ScriptMethod Dispose {}
        $${scope==='allusers'?'machine':'user'} = $key
        function Simulate-Install($FilePath,$ArgumentList,[switch]$PassThru) {
          [IO.File]::AppendAllText($env:LOG,($ArgumentList -join ' '))
          return $null
        }
        if ($user -and`).replace('Start-Process','Simulate-Install').replace(/    \$installer\.WaitForExit[\s\S]*?\} finally \{/, '  } catch { exit 2 }\n} finally {');
      assert.doesNotMatch(isolated,/Start-Process|Registry|Get-Process|MessageBox/);
      args.push(Buffer.from(isolated,'utf16le').toString('base64'));
      options.env.LOG=log;
      const child=spawn(bin,args,options);
      child.unref=()=>{};
      ended=new Promise(done=>child.once('exit',done));
      return child;
    });
    if(scope==='tamper') await assert.rejects(ready);
    else {
      const commit=await ready;
      assert.throws(()=>writeFileSync(file,'tamper'));
      assert.equal(existsSync(log),false);
      await commit(scope!=='cancel');
    }
    const code=await ended;
    if(scope==='cancel'||scope==='tamper') assert.equal(existsSync(log),false);
    else {
      assert.equal(code,0);
      assert.equal(readFileSync(log,'utf8'),`exit /S /${scope} --updated --force-run`);
    }
  }
});

test('私有升级只向固定 API 授权，签名跳转去凭据，重复调用互斥', async t => {
  const s = fixture(t);
  const pending = s.update(next, true);
  assert.match(await s.update(next, true), /正在进行/);
  assert.equal(await pending, '');
  assert.equal(s.tokens, 1);
  assert.deepEqual(s.calls.map(c => c.options.headers?.Authorization), ['Bearer secret','Bearer secret',undefined]);
  assert.deepEqual(s.calls.map(c => c.options.redirect), ['error','manual','manual']);
  assert.deepEqual(s.events.slice(-6), ['正在下载 100%','正在校验 SHA-256…','正在复核安装目录和文件…','ready','install','quit']);
  assert.equal(s.prepared.body, 'fixture');
  assert.equal(s.prepared.sha, sha);
  assert.equal(s.prepared.channel, 'beta');
});

test('匿名正式版拒绝跨通道、同版、降级和非布尔授权', async t => {
  const s = fixture(t, '0.6.0');
  for (const v of [next,'0.5.0','0.4.0','../setup.exe','9.0.0-rc.1']) assert.match(await s.update(v,true),/同通道/);
  assert.match(await s.update('0.6.0','true'),/同通道/);
  assert.equal(s.calls.length,0);
  assert.equal(await s.update('0.6.0',false),'');
  assert.equal(s.tokens,0);
  assert.ok(s.calls.every(c=>!c.options.headers?.Authorization));
  assert.equal(s.prepared.channel,'stable');
});

test('拒绝伪造元数据、危险跳转、截断、摘要错误和二次跳转，清理后重试', async t => {
  for (const patch of [{name:'other-x64.exe'},{url:api+'/assets/43'},{browser_download_url:web+'/download/wrong'},
    {digest:null},{digest:'sha1:bad'},{digest:'sha256:'+'a'.repeat(64)},{size:6},{size:8}]) {
    const s=fixture(t);
    Object.assign(s.asset,patch);
    assert.ok(await s.update(next,false));
    assert.equal(s.prepared,undefined);
    assert.deepEqual(readdirSync(s.temp),[]);
  }
  for (const location of ['http://objects.githubusercontent.com/a','https://release-assets.githubusercontent.com.evil.test/a',
    'https://token@objects.githubusercontent.com/a','https://objects.githubusercontent.com:88/a']) {
    const s=fixture(t);
    s.location=location;
    assert.match(await s.update(next,true),/重定向/);
    assert.equal(s.calls.length,2);
  }
  const s=fixture(t);
  s.release.draft=true;
  assert.match(await s.update(next,false),/重新检查/);
  s.release.draft=false;
  s.status=302;
  assert.match(await s.update(next,false),/下载失败/);
  s.status=200;
  s.body='corrupt';
  assert.match(await s.update(next,false),/校验失败/);
  s.body='fixture';
  assert.equal(await s.update(next,false),'');
});

test('未保存、任务、终端、取消、进程失败和确认后新任务都禁止退出', async t => {
  for (const patch of [{clean:false},{tasks:true},{terminals:true},{confirmed:false},{failed:true},{late:true},{tasks:undefined}]) {
    const s=Object.assign(fixture(t),patch);
    const error=await s.update(next,true);
    assert.ok(error && !error.includes('secret'));
    assert.ok(!s.events.includes('quit')&&!s.events.includes('install'));
    if (patch.late) assert.equal(s.events.at(-1),'cancel');
    assert.deepEqual(readdirSync(s.temp),[]);
  }
});

test('替身安装进程只接收握手信号，核对打包来源、NSIS 安装范围和重启宏', async () => {
  const require=createRequire(import.meta.url);
  const { UUID }=require('builder-util-runtime');
  const config=require('../desktop/electron-builder.cjs');
  assert.equal(config.nsis.runAfterFinish,false);
  assert.equal(config.nsis.oneClick,false);
  for(const [channel,id] of Object.entries(installIds)) {
    assert.equal(id,UUID.v5('local.apix.controlcenter'+(channel==='beta'?'.beta':''),UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3')));
  }
  const prepare=readFileSync('scripts/prepare-desktop.mjs','utf8');
  assert.match(prepare,/\['src', 'dist', 'web'\]/);
  assert.match(prepare,/'main.cjs'.*'preload.cjs'/);
  const template=name=>readFileSync('node_modules/app-builder-lib/templates/nsis/'+name,'utf8');
  assert.match(template('installSection.nsh'),/isForceRun\}\s+\$\{andIf\} \$\{Silent\}\s+!insertmacro doStartApp/);
  assert.match(template('multiUser.nsh'),/InstallLocation/);
  assert.match(template('common.nsh'),/ExecShellAsUser/);
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),unref(){}});
  let invocation;
  const ready=prepareInstaller({file:resolve('fake.exe'),sha,version:next,channel:'beta'},(file,args,options)=>{
    invocation={file,args,options};
    return child;
  });
  child.stdout.write('ready\r\n');
  const commit=await ready;
  assert.equal(child.stdin.read(),null);
  await commit(true);
  assert.equal(child.stdin.read().toString(),'install\n');
  assert.equal(invocation.options.env.UPDATE_GUID,installIds.beta);
  assert.equal(invocation.options.env.GH_TOKEN,undefined);
  const script=Buffer.from(invocation.args.at(-1),'base64').toString('utf16le');
  assert.match(script,/Get-FileHash[\s\S]+ReadLine[\s\S]+WaitForExit\(60000\)[\s\S]+Start-Process.*'\/S', \$scope, '--updated', '--force-run'/);
});
