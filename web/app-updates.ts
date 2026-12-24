import {html} from './html.js';

type RunMode='desktop'|'desktop-dev'|'source';
type UpdateChannel='stable'|'beta';
type UpdateAuthMode='anonymous'|'gh';
type UpdateStatus='update_available'|'up_to_date'|'no_beta'|'no_release'|'access_denied'|'gh_unavailable'|'network_error';

type UpdateBridge={installUpdate:(version:string,useGh:boolean,progress:(text:string)=>void)=>Promise<string>};

type VersionInfo={
  currentVersion:string;
  mode:RunMode;
  repository:string;
  releasesUrl:string;
};

type InstallerAsset={
  name:string;
  url:string;
  size:number|null;
};

type UpdateCheckResult={
  channel:UpdateChannel;
  currentVersion:string;
  mode:RunMode;
  authMode?:UpdateAuthMode;
  status:UpdateStatus;
  latestVersion?:string|null;
  aheadOfChannel?:boolean;
  tagName?:string;
  publishedAt?:string|null;
  releaseUrl?:string|null;
  releasesPageUrl:string;
  windowsInstaller?:InstallerAsset|null;
  untrustedLinkBlocked?:boolean;
  sourceNotice?:string|null;
  suggestedChannel?:UpdateChannel|null;
  suggestedVersion?:string|null;
  httpStatus?:number|null;
  reasonCode?:string|null;
  detail?:string;
  error?:string;
  checkedAt?:string;
};

const OFFICIAL_RELEASES_FALLBACK='https://github.com/Makimasdog/ApiX-Control-Center/releases';
const OFFICIAL_RELEASES_PATH='/Makimasdog/ApiX-Control-Center/releases';

const modeLabels:Record<RunMode,string>={
  desktop:'桌面安装包',
  'desktop-dev':'桌面开发版',
  source:'源码运行',
};

const channelLabels:Record<UpdateChannel,string>={
  stable:'正式版',
  beta:'Beta 测试版',
};

function isTrustedUrl(value:unknown):value is string{
  if(typeof value!=='string')return false;
  const trimmed=value.trim();
  if(trimmed!==value||/[\s\u0000-\u001f\u007f]/.test(trimmed))return false;
  try{
    const parsed=new URL(trimmed);
    if(parsed.protocol!=='https:')return false;
    if(parsed.hostname.toLowerCase()!=='github.com')return false;
    if(parsed.port||parsed.username||parsed.password)return false;
    return parsed.pathname===OFFICIAL_RELEASES_PATH||
      (parsed.pathname.startsWith(`${OFFICIAL_RELEASES_PATH}/`)&&!parsed.pathname.includes('..')&&!parsed.pathname.includes('\\'));
  }catch{
    return false;
  }
}

function formatSize(bytes:number|null){
  if(typeof bytes!=='number'||bytes<=0)return '';
  const mb=bytes/(1024*1024);
  return `（${mb.toFixed(1)} MB）`;
}

function renderNotes(result:UpdateCheckResult,extraNotes:string[]=[]){
  const parts:string[]=[];
  if(result.untrustedLinkBlocked){
    parts.push(html`<p class="updates-note is-warning">检测到非官方 Release 链接，已屏蔽；请仅通过官方地址手动查看。</p>`);
  }
  if(result.sourceNotice){
    parts.push(html`<p class="updates-note">${result.sourceNotice}</p>`);
  }
  for(const note of extraNotes){
    if(note)parts.push(html`<p class="updates-note">${note}</p>`);
  }
  if(result.detail){
    parts.push(html`<p class="updates-note">接口详情：${result.detail}</p>`);
  }
  return parts.join('');
}

function renderResult(result:UpdateCheckResult){
  const label=channelLabels[result.channel];
  const authNote=result.authMode==='gh'?'本次使用本机 gh 登录会话只读查询（仅 GET github.com）。':'本次为匿名查询（未使用任何登录凭证）。';
  const releaseLink=isTrustedUrl(result.releaseUrl)
    ?html`<a class="updates-link" href="${result.releaseUrl}" target="_blank" rel="noopener noreferrer">查看 ${result.tagName??`v${result.latestVersion??''}`} 官方 Release</a>`
    :'';
  const linksRow=(links:string[])=>links.some(Boolean)
    ?'<div class="updates-links">'+links.join('')+'</div>'
    :'';

  if(result.status==='update_available'){
    const installerLink=result.windowsInstaller&&isTrustedUrl(result.windowsInstaller.url)
      ?html`<a class="updates-link" href="${result.windowsInstaller.url}" target="_blank" rel="noopener noreferrer">下载 ${result.windowsInstaller.name}${formatSize(result.windowsInstaller.size)}</a>`
      :'';
    return '<div class="updates-result is-available">'
      +html`<p class="updates-result-title"><strong>${result.channel==='beta'?'Beta 测试版':'正式版'}更新可用：v${result.latestVersion??''}</strong>（当前版本 v${result.currentVersion}）。</p>`
      +'<p class="updates-note">点击链接将在浏览器打开官方页面核对后下载，本页不会静默下载或执行安装包。</p>'
      +linksRow([releaseLink,installerLink])
      +renderNotes(result,[authNote])
      +'</div>';
  }

  if(result.status==='up_to_date'){
    if(result.aheadOfChannel){
      return '<div class="updates-result is-current">'
        +html`<p class="updates-result-title"><strong>当前版本 v${result.currentVersion} 已高于最新${result.channel==='beta'?'Beta 测试版':'正式版'} v${result.latestVersion??''}，无需降级</strong></p>`
        +html`<p>${label}通道的最新版本为 v${result.latestVersion??''}。为避免版本回退，本页不会提供较低版本的下载按钮。</p>`
        +(releaseLink?linksRow([releaseLink]):'')
        +renderNotes(result,[authNote])
        +'</div>';
    }
    return '<div class="updates-result is-current">'
      +html`<p class="updates-result-title"><strong>${result.channel==='beta'?'当前 Beta 测试版':'当前正式版'}已是最新版本</strong>（当前 v${result.currentVersion}${result.latestVersion?`，官方最新 v${result.latestVersion}`:''}）。</p>`
      +(releaseLink?linksRow([releaseLink]):'')
      +renderNotes(result,[authNote])
      +'</div>';
  }

  if(result.status==='no_beta'||result.status==='no_release'){
    const otherLabel=result.channel==='beta'?channelLabels.stable:channelLabels.beta;
    const suggested=result.suggestedChannel&&result.suggestedVersion
      ?html`<p class="updates-note">仓库中已有${otherLabel} v${result.suggestedVersion}，如需查看可切换通道。</p>`
      :'';
    const switchButton=result.suggestedChannel
      ?`<div class="updates-links"><button type="button" class="outline-button" data-updates-switch-channel="${result.suggestedChannel}">检查${otherLabel}</button></div>`
      :'';
    const title=result.status==='no_beta'?'官方仓库暂无 Beta 测试版 Release':'官方仓库暂无正式版（Stable）Release';
    const desc=result.status==='no_beta'
      ?'仓库当前可以访问，但尚未发布标记为 prerelease 且版本号合法的预发行版本；不会虚构 Beta 版本号。'
      :'仓库当前可以访问，但没有已发布的正式版（非 prerelease）Release；不会把预发行版当作正式版。';
    return '<div class="updates-result is-muted">'
      +html`<p class="updates-result-title"><strong>${title}</strong></p>`
      +html`<p>${desc}</p>`
      +suggested
      +switchButton
      +renderNotes(result,['也可直接使用下方“手动获取路径”前往官方 Release 页面查看。',authNote])
      +'</div>';
  }

  if(result.status==='access_denied'){
    const codePart=typeof result.httpStatus==='number'?html`（HTTP ${result.httpStatus}）`:'';
    const title=result.authMode==='gh'
      ?'当前 gh 登录身份无权限查看官方 Release'
      :'匿名身份无法查看官方 Release（权限不可见）';
    const hint=result.authMode==='gh'
      ?'请确认本机已执行 gh auth login，且该 GitHub 账号已被加入官方仓库协作者或团队；可先在终端运行 gh auth status 核对登录账号。'
      :'私有仓库对匿名接口不可见（返回 404）。若你已在 gh 登录有权限的账号，可勾选上方 gh 授权后重新检查；也可以直接使用下方“手动获取路径”。';
    return '<div class="updates-result is-warning">'
      +'<p class="updates-result-title"><strong>'+title+'</strong>'+codePart+'</p>'
      +html`<p>${result.error||'当前身份无权读取官方仓库 Release 信息，这不代表当前已是最新版本。'}</p>`
      +renderNotes(result,[hint,'该结果只表示权限不可见，不代表“已是最新”，也未伪造任何版本号。',authNote])
      +'</div>';
  }

  if(result.status==='gh_unavailable'){
    return '<div class="updates-result is-warning">'
      +'<p class="updates-result-title"><strong>本机 gh 授权工具不可用</strong></p>'
      +html`<p>${result.error||'未检测到本机 gh CLI，请先安装并登录，或取消勾选改用手动获取路径。'}</p>`
      +renderNotes(result,['取消勾选“使用本机 gh 授权”后，仍可使用官方 Release 页面手动获取。',authNote])
      +'</div>';
  }

  return '<div class="updates-result is-error">'
    +html`<p class="updates-result-title"><strong>检查更新失败：</strong>${result.error||'网络连接异常，请稍后重试。'}</p>`
    +renderNotes(result,['网络或服务异常不会改变本地版本，也不会被当作“已是最新”；可稍后重试或使用下方手动获取路径。',authNote])
    +'</div>';
}

function manualGuideHtml(){
  return html`<div class="updates-manual-head">
    <strong>手动获取路径</strong>
    <span>普通体验者无需在 ApiX 内授权 gh，按以下步骤手动下载</span>
  </div>
  <ol class="updates-manual-steps">
    <li>在浏览器中先登录<strong>已被授予该仓库权限</strong>的 GitHub 账号。仓库为私有状态时，未登录或无权限账号直接打开官方页面也会看到 404。</li>
    <li>打开 <a class="updates-link" data-updates-manual-link href="${OFFICIAL_RELEASES_FALLBACK}" target="_blank" rel="noopener noreferrer">官方 Release 页面</a>，在对应版本的 Assets 中下载 Windows x64 安装包（文件名以 「-x64.exe」 结尾）。</li>
  </ol>
  <div class="updates-copy-row">
    <input type="text" readonly value="${OFFICIAL_RELEASES_FALLBACK}" data-updates-url-input aria-label="官方 Release 页面地址" />
    <button type="button" class="outline-button" data-updates-copy>复制官方地址</button>
  </div>`;
}

export function mountAppUpdates(container:HTMLElement|null){
  if(!container||container.dataset.updatesMounted)return;
  container.dataset.updatesMounted='true';
  container.innerHTML=html`<div class="updates-head">
    <div>
      <h2>版本与更新</h2>
      <p class="updates-desc">仅在你点击后检查官方 GitHub Release。Windows 安装版可下载同通道更新，校验通过并确认后安装重启。</p>
    </div>
    <span class="updates-mode-badge" data-updates-mode>读取中…</span>
  </div>
  <div class="updates-meta">
    <span>当前版本：<strong data-updates-version>—</strong></span>
    <a class="updates-link" data-updates-official-link href="${OFFICIAL_RELEASES_FALLBACK}" target="_blank" rel="noopener noreferrer">打开官方 Release 页面</a>
  </div>
  <div class="updates-controls">
    <label for="updates-channel">检查通道
      <select id="updates-channel" data-updates-channel aria-label="检查更新通道">
        <option value="stable">正式版（Stable）</option>
        <option value="beta">Beta 测试版</option>
      </select>
    </label>
    <button type="button" class="outline-button" data-updates-check>检查更新</button>
  </div>
  <div class="updates-auth">
    <label for="updates-use-gh">
      <input type="checkbox" id="updates-use-gh" data-updates-use-gh />
      使用本机已登录的 gh 读取私有版本和安装包
    </label>
    <p class="updates-note">默认不勾选，不使用任何登录凭证；勾选后仅在检查或下载时使用 gh 授权读取官方仓库，凭据不会随下载跳转转发。</p>
  </div>
  <div class="updates-status" data-updates-status role="status" aria-live="polite">
    <p class="updates-note">尚未检查更新。私有仓库下匿名检查会提示权限不可见（HTTP 404），这不是“已是最新”。</p>
  </div>
  <div class="updates-manual" data-updates-manual>`+manualGuideHtml()+`</div>`;

  const versionEl=container.querySelector<HTMLElement>('[data-updates-version]')!;
  const modeEl=container.querySelector<HTMLElement>('[data-updates-mode]')!;
  const officialLink=container.querySelector<HTMLAnchorElement>('[data-updates-official-link]')!;
  const manualLink=container.querySelector<HTMLAnchorElement>('[data-updates-manual-link]')!;
  const urlInput=container.querySelector<HTMLInputElement>('[data-updates-url-input]')!;
  const copyButton=container.querySelector<HTMLButtonElement>('[data-updates-copy]')!;
  const channelSelect=container.querySelector<HTMLSelectElement>('[data-updates-channel]')!;
  const useGhCheckbox=container.querySelector<HTMLInputElement>('[data-updates-use-gh]')!;
  const checkButton=container.querySelector<HTMLButtonElement>('[data-updates-check]')!;
  const statusEl=container.querySelector<HTMLElement>('[data-updates-status]')!;
  let checking=false;
  const bridge=(window as Window & {apixDesktop?:UpdateBridge}).apixDesktop;
  let nativeChannel:UpdateChannel='stable';
  let installVersion='';
  const lock=(busy:boolean)=>{
    checking=busy;
    checkButton.disabled=channelSelect.disabled=useGhCheckbox.disabled=busy;
  };
  lock(true);
  // 直聊的文档级按钮代理会在点击后重置 disabled。
  container.addEventListener('click',event=>{
    if(event.target instanceof Element&&event.target.closest('button'))event.stopPropagation();
  });

  const syncOfficialLinks=(url:unknown)=>{
    const href=isTrustedUrl(url)?url.trim():OFFICIAL_RELEASES_FALLBACK;
    officialLink.href=href;
    manualLink.href=href;
    urlInput.value=href;
  };

  void fetch('/api/app-version',{headers:{Accept:'application/json'}}).then(async response=>{
    if(!response.ok)throw new Error(`HTTP ${response.status}`);
    const info=await response.json() as VersionInfo;
    versionEl.textContent=`v${info.currentVersion}`;
    modeEl.textContent=modeLabels[info.mode]??modeLabels.source;
    modeEl.dataset.mode=info.mode;
    nativeChannel=info.currentVersion.includes('-beta.')?'beta':'stable';
    channelSelect.value=nativeChannel;
    if(info.mode!=='desktop')statusEl.textContent='源码和开发模式请通过 Git 更新，或手动获取 Windows 安装包。';
    syncOfficialLinks(info.releasesUrl);
  }).catch(()=>{
    versionEl.textContent='未知';
    modeEl.textContent='版本读取失败';
    modeEl.dataset.mode='unknown';
  }).finally(()=>lock(false));

  const runCheck=async()=>{
    if(checking)return;
    lock(true);
    installVersion='';
    checkButton.textContent='正在检查…';
    const channel:UpdateChannel=channelSelect.value==='beta'?'beta':'stable';
    const authMode:UpdateAuthMode=useGhCheckbox.checked?'gh':'anonymous';
    statusEl.innerHTML=html`<p class="updates-note">正在检查官方${channel==='beta'?' Beta 测试版':'正式版'}（${authMode==='gh'?'gh 授权':'匿名'}查询）…</p>`;
    try{
      const params=new URLSearchParams({channel,auth:authMode});
      const response=await fetch(`/api/app-updates?${params.toString()}`,{headers:{Accept:'application/json'}});
      if(!response.ok)throw new Error(`HTTP ${response.status}`);
      const result=await response.json() as UpdateCheckResult;
      syncOfficialLinks(result.releasesPageUrl);
      statusEl.innerHTML=renderResult(result);
      if(result.status==='update_available'&&result.mode==='desktop'&&bridge?.installUpdate){
        const note=document.createElement('p');
        note.className='updates-note';
        if(channel!==nativeChannel)note.textContent='仅支持同通道安装，请切回当前版本的通道检查。';
        else if(!result.latestVersion||result.untrustedLinkBlocked||!result.windowsInstaller)note.textContent='未找到可信的 Windows 安装包。';
        else{
          installVersion=result.latestVersion;
          const button=document.createElement('button');
          button.type='button';
          button.className='outline-button';
          button.dataset.updatesInstall='';
          button.textContent='下载更新并安装'+formatSize(result.windowsInstaller.size);
          statusEl.append(button);
          note.dataset.updatesProgress='';
          note.textContent='请先保存文件、结束任务并关闭终端。下载校验后将确认重启。';
        }
        statusEl.append(note);
      }
    }catch{
      statusEl.innerHTML=renderResult({
        channel,
        currentVersion:versionEl.textContent?.replace(/^v/,'')??'',
        mode:'source',
        status:'network_error',
        releasesPageUrl:OFFICIAL_RELEASES_FALLBACK,
        error:'无法完成更新检查请求，请确认本地服务和网络状态后重试。',
      });
    }finally{
      lock(false);
      checkButton.textContent='检查更新';
    }
  };

  for(const control of [channelSelect,useGhCheckbox])control.addEventListener('change',()=>{
    installVersion='';
    statusEl.textContent='通道或授权已变更，请重新检查更新。';
  });
  checkButton.addEventListener('click',()=>{void runCheck();});
  statusEl.addEventListener('click',async event=>{
    const button=event.target instanceof Element?event.target.closest<HTMLButtonElement>('[data-updates-install]'):null;
    if(!button||checking||!bridge||!installVersion)return;
    const note=statusEl.querySelector<HTMLElement>('[data-updates-progress]')!;
    lock(true);
    button.disabled=true;
    try{
      const error=await bridge.installUpdate(installVersion,useGhCheckbox.checked,text=>{note.textContent=text;});
      note.textContent=error||'正在退出，安装后将自动重启…';
      if(!error)return;
    }catch{
      note.textContent='无法启动桌面更新，请重新检查或手动安装。';
    }
    button.textContent='重试下载并安装';
    button.disabled=false;
    lock(false);
  });
  statusEl.addEventListener('click',event=>{
    const target=event.target instanceof Element?event.target.closest<HTMLButtonElement>('[data-updates-switch-channel]'):null;
    if(!target||checking)return;
    const next=target.dataset.updatesSwitchChannel==='beta'?'beta':'stable';
    channelSelect.value=next;
    void runCheck();
  });

  copyButton.addEventListener('click',async()=>{
    const url=urlInput.value;
    let copied=false;
    try{
      if(typeof navigator!=='undefined'&&navigator.clipboard?.writeText){
        await navigator.clipboard.writeText(url);
        copied=true;
      }
    }catch{
      copied=false;
    }
    if(!copied){
      urlInput.focus();
      urlInput.select();
      copyButton.textContent='已选中，请 Ctrl+C';
    }else{
      copyButton.textContent='已复制';
    }
    window.setTimeout(()=>{copyButton.textContent='复制官方地址';},2000);
  });
}
