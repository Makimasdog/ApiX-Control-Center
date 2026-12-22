import {html} from './html.js';

type RunMode='desktop'|'desktop-dev'|'source';
type UpdateChannel='stable'|'beta';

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
  status:'update_available'|'up_to_date'|'no_beta'|'no_release'|'network_error';
  latestVersion?:string|null;
  tagName?:string;
  publishedAt?:string|null;
  releaseUrl?:string|null;
  releasesPageUrl:string;
  windowsInstaller?:InstallerAsset|null;
  untrustedLinkBlocked?:boolean;
  sourceNotice?:string|null;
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

function isTrustedUrl(value:unknown):value is string{
  if(typeof value!=='string')return false;
  try{
    const parsed=new URL(value);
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

function renderResult(result:UpdateCheckResult){
  const notices:string[]=[];
  if(result.untrustedLinkBlocked){
    notices.push(html`<p class="updates-note is-warning">检测到非官方 Release 链接，已屏蔽；请仅通过下方官方地址查看。</p>`);
  }
  if(result.sourceNotice){
    notices.push(html`<p class="updates-note">${result.sourceNotice}</p>`);
  }

  const releaseLink=isTrustedUrl(result.releaseUrl)
    ?html`<a class="updates-link" href="${result.releaseUrl}" target="_blank" rel="noopener noreferrer">查看 ${result.tagName??`v${result.latestVersion??''}`} 官方 Release</a>`
    :'';
  const installerLink=result.windowsInstaller&&isTrustedUrl(result.windowsInstaller.url)
    ?html`<a class="updates-link" href="${result.windowsInstaller.url}" target="_blank" rel="noopener noreferrer">下载 ${result.windowsInstaller.name}${formatSize(result.windowsInstaller.size)}</a>`
    :'';
  const linksRow=releaseLink||installerLink
    ?'<div class="updates-links">'+releaseLink+installerLink+'</div>'
    :'';
  const extra=linksRow+notices.join('');

  if(result.status==='update_available'){
    const label=result.channel==='beta'?'Beta 测试版':'正式版';
    return '<div class="updates-result is-available">'
      +html`<p><strong>发现新的${label}：v${result.latestVersion??''}</strong>（当前版本 v${result.currentVersion}）。点击链接将在浏览器打开官方页面，不会静默下载或执行安装。</p>`
      +extra
      +'</div>';
  }
  if(result.status==='up_to_date'){
    const label=result.channel==='beta'?'Beta 测试版':'正式版';
    return '<div class="updates-result is-current">'
      +html`<p><strong>当前已是${label}最新版本</strong>（v${result.currentVersion}${result.latestVersion?`，官方最新 v${result.latestVersion}`:''}）。</p>`
      +extra
      +'</div>';
  }
  if(result.status==='no_beta'){
    return '<div class="updates-result is-muted">'
      +'<p><strong>当前暂无官方 Beta 测试版。</strong>官方仓库尚未发布标记为 prerelease 的测试版本，不会虚构版本号。</p>'
      +notices.join('')
      +'</div>';
  }
  if(result.status==='no_release'){
    return '<div class="updates-result is-muted">'
      +'<p><strong>当前暂无可用的官方正式版 Release。</strong>你可以直接打开官方页面查看最新动态。</p>'
      +notices.join('')
      +'</div>';
  }
  return '<div class="updates-result is-error">'
    +html`<p><strong>检查更新失败：</strong>${result.error??'网络连接异常，请稍后重试。'}</p>`
    +notices.join('')
    +'</div>';
}

export function mountAppUpdates(container:HTMLElement|null){
  if(!container||container.dataset.updatesMounted)return;
  container.dataset.updatesMounted='true';
  container.innerHTML=html`<div class="updates-head">
    <div>
      <h2>版本与更新</h2>
      <p class="updates-desc">仅在你主动点击后检查官方 GitHub Release，不会静默下载或执行安装包。</p>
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
  <div class="updates-status" data-updates-status role="status" aria-live="polite">
    <p class="updates-note">尚未检查更新。请选择通道后点击“检查更新”。</p>
  </div>`;

  const versionEl=container.querySelector<HTMLElement>('[data-updates-version]')!;
  const modeEl=container.querySelector<HTMLElement>('[data-updates-mode]')!;
  const officialLink=container.querySelector<HTMLAnchorElement>('[data-updates-official-link]')!;
  const channelSelect=container.querySelector<HTMLSelectElement>('[data-updates-channel]')!;
  const checkButton=container.querySelector<HTMLButtonElement>('[data-updates-check]')!;
  const statusEl=container.querySelector<HTMLElement>('[data-updates-status]')!;
  let checking=false;

  void fetch('/api/app-version',{headers:{Accept:'application/json'}}).then(async response=>{
    if(!response.ok)throw new Error(`HTTP ${response.status}`);
    const info=await response.json() as VersionInfo;
    versionEl.textContent=`v${info.currentVersion}`;
    modeEl.textContent=modeLabels[info.mode]??modeLabels.source;
    modeEl.dataset.mode=info.mode;
    officialLink.href=isTrustedUrl(info.releasesUrl)?info.releasesUrl:OFFICIAL_RELEASES_FALLBACK;
    if(info.mode==='source'){
      statusEl.innerHTML=html`<p class="updates-note">当前为源码运行版本，可通过 Git 或前往官方 Release 页面手动更新；点击“检查更新”仅查询版本状态。</p>`;
    }else if(info.mode==='desktop-dev'){
      statusEl.innerHTML=html`<p class="updates-note">当前为桌面开发模式，更新请通过 Git 同步源码；点击“检查更新”仅查询版本状态。</p>`;
    }
  }).catch(()=>{
    versionEl.textContent='未知';
    modeEl.textContent='版本读取失败';
    modeEl.dataset.mode='unknown';
  });

  checkButton.addEventListener('click',async()=>{
    if(checking)return;
    checking=true;
    checkButton.disabled=true;
    checkButton.textContent='正在检查…';
    const channel:UpdateChannel=channelSelect.value==='beta'?'beta':'stable';
    statusEl.innerHTML=html`<p class="updates-note">正在检查官方 ${channel==='beta'?'Beta 测试版':'正式版'}…</p>`;
    try{
      const response=await fetch(`/api/app-updates?channel=${encodeURIComponent(channel)}`,{headers:{Accept:'application/json'}});
      if(!response.ok)throw new Error(`HTTP ${response.status}`);
      const result=await response.json() as UpdateCheckResult;
      if(isTrustedUrl(result.releasesPageUrl))officialLink.href=result.releasesPageUrl;
      statusEl.innerHTML=renderResult(result);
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
      checking=false;
      checkButton.disabled=false;
      checkButton.textContent='检查更新';
    }
  });
}
