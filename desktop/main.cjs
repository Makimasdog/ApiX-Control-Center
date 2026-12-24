const {pathToFileURL}=require('node:url');
const { app, BrowserWindow, Menu, Notification, dialog, shell, ipcMain } = require('electron');
const { join, resolve } = require('node:path');
const { mkdirSync, existsSync, copyFileSync, createWriteStream, writeFileSync } = require('node:fs');
const { startBackend } = require('./backend.cjs');
const { createWorkerNotifications } = require('./worker-notifications.cjs');
const { isTrustedReleaseUrl } = require('./release-url.cjs');
const { spawn } = require('node:child_process');

let window;
let backend;
let development;
let workerNotifications;
let notificationTimer;
const dev = !app.isPackaged && !!process.env.APIX_DEV_ROOT;
let quitting = false;
let exitReady = false;
const smoke = process.argv.includes('--smoke-test');
const beta = app.isPackaged && app.getVersion().includes('-beta.');
const profile = dev ? 'ApiX-Control-Center-Dev' : beta ? 'ApiX-Control-Center-Beta' : 'ApiX-Control-Center';
const dataDir = resolve(process.env.APIX_DESKTOP_DATA_DIR || join(app.getPath('appData'), profile));
mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
  app.on('before-quit', event => {
    if (exitReady) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    clearInterval(notificationTimer);
    workerNotifications?.stop();
    void (async () => { await development?.stop(); await backend?.stop(); exitReady = true; app.quit(); })();
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(start).catch(error => {
    if (smoke) { mkdirSync(dataDir, { recursive: true }); writeFileSync(join(dataDir, 'smoke-result.json'), JSON.stringify({ error: error.message })); }
    else dialog.showErrorBox('ApiX 无法启动', `${error.message}\n\n日志目录：${dataDir}`);
    app.quit();
  });
}

async function start() {
  if (process.platform !== 'win32') throw new Error('本桌面版本仅支持 Windows。');
  app.setAppUserModelId(beta ? 'local.apix.controlcenter.beta' : app.isPackaged ? 'local.apix.controlcenter' : process.execPath);
  mkdirSync(dataDir, { recursive: true });
  const root = dev ? resolve(process.env.APIX_DEV_ROOT) : app.isPackaged ? join(process.resourcesPath, 'backend') : join(app.getAppPath(), '../backend');
  const envFile = join(dataDir, '.env');
  if (!existsSync(envFile)) copyFileSync(join(root, '.env.example'), envFile);
  const log = createWriteStream(join(dataDir, 'desktop.log'), { flags: 'w' });
  log.on('error', error => { dialog.showErrorBox('ApiX 日志写入失败', error.message); app.quit(); });
  const {readOwnerToken}=await import(pathToFileURL(join(root,'src/infrastructure/owner-access.mjs')).href);
  const ownerToken=readOwnerToken(dataDir);
  const backendOptions={ root, dataDir, log, ownerToken, isPackaged: app.isPackaged, ...(dev?{node:process.env.APIX_DEV_NODE}:{}), onExit: () => {
    if (!quitting) { dialog.showErrorBox('ApiX 后端已停止', `请重新启动应用。日志目录：${dataDir}`); app.quit(); }
  } };
  backend=await startBackend(backendOptions);
  if (quitting) { await backend.stop(); return; }
  window = new BrowserWindow({
    title: 'ApiX Control Center', width: 1440, height: 960, minWidth: 960, minHeight: 640, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload:join(__dirname,'preload.cjs') },
  });
  const rendererErrors=[];
  if(smoke)window.webContents.on('console-message',details=>{if(details.level==='error'&&rendererErrors.length<20)rendererErrors.push(details.message);});
  const allowed = value => { try { return new URL(value).origin === backend.url; } catch { return false; } };
  window.webContents.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault(); });
  window.webContents.on('will-redirect', (event, url) => { if (!allowed(url)) event.preventDefault(); });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isTrustedReleaseUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  const secureResponses=()=>window.webContents.session.webRequest.onHeadersReceived({ urls: [backend.url + '/*'] }, (details, callback) => callback({
    responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [
      `default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws://${new URL(backend.url).host}; object-src 'none'; base-uri 'none'; frame-src 'none'`,
    ] },
  }));
  secureResponses();
  if (app.isPackaged && !smoke && process.arch === 'x64') {
    const { createDesktopUpdate } = await import(pathToFileURL(join(root, 'src/infrastructure/desktop-updates.mjs')).href);
    const contents = window.webContents;
    const trusted = () => !quitting && !contents.isDestroyed() && allowed(contents.getURL()) && new URL(contents.getURL()).pathname === '/';
    const update = createDesktopUpdate({
      currentVersion: app.getVersion(), temp: app.getPath('temp'),
      progress: text => { if (trusted()) contents.send('apix:update-progress', text); },
      activity: async () => {
        const response = await fetch(backend.url + '/api/app-update-activity', {
          headers: { Authorization: 'Bearer ' + ownerToken }, signal: AbortSignal.timeout(3000), redirect: 'error',
        });
        if (!response.ok) throw new Error();
        return response.json();
      },
      clean: async () => trusted() && await contents.executeJavaScript(`!document.querySelector('[data-settings-panel][data-unsaved="true"]') && window.dispatchEvent(new Event('beforeunload', {cancelable:true}))`) && trusted(),
      confirm: version => dialog.showMessageBoxSync(window, {
        type: 'question', title: '安装更新', message: '已通过 SHA-256 校验。退出 ApiX 并安装 v' + version + '？',
        detail: '请确认已保存工作。安装完成后将自动重启。', buttons: ['取消', '安装并重启'], defaultId: 0, cancelId: 0,
      }) === 1,
      quit: () => app.quit(),
    });
    ipcMain.handle('apix:install-update', (event, version, useGh) => {
      if (!trusted() || event.sender !== contents || event.senderFrame !== contents.mainFrame) return '当前页面不可更新。';
      return update(version, useGh);
    });
  }
  window.webContents.on('render-process-gone', () => {
    if (!quitting) { dialog.showErrorBox('ApiX 窗口已停止', '请重新启动应用，运行记录保留在数据目录。'); app.quit(); }
  });
  window.on('close', event => {
    if (quitting || smoke) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: 'question', title: '退出 ApiX', message: '退出将停止本桌面实例的后端和正在运行的员工任务。',
      buttons: ['取消', '退出并停止任务'], defaultId: 0, cancelId: 0,
    });
    event.preventDefault();
    if (choice === 1) app.quit();
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '应用', submenu: [
      { label: '打开数据与日志目录', click: () => void shell.openPath(dataDir) },
      { label: '编辑模型密钥配置（重启生效）', click: () => {
        const editor = spawn(join(process.env.SystemRoot, 'System32/notepad.exe'), [envFile], { detached: true, stdio: 'ignore' });
        editor.once('error', error => dialog.showErrorBox('无法打开配置', error.message)); editor.unref();
      } },
      { type: 'separator' }, { label: '退出', click: () => window.close() },
    ] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '视图', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
  ]));
  await window.loadURL(backend.url,{extraHeaders:`Authorization: Bearer ${ownerToken}\r\n`});
  if(dev){
    window.on('page-title-updated',(event,title)=>{event.preventDefault();window.setTitle(title+' · 开发版');});window.setTitle(window.getTitle()+' · 开发版');
    development=require('./dev-watch.cjs').startDevelopment({root,node:process.env.APIX_DEV_NODE,log,
      restart:async()=>{await backend.stop();if(quitting)return;backend=await startBackend(backendOptions);if(quitting){await backend.stop();return;}secureResponses();await window.loadURL(backend.url,{extraHeaders:`Authorization: Bearer ${ownerToken}\r\n`});},
      reload:async()=>{if(!quitting)window.webContents.reloadIgnoringCache();}});
  }
  if (!smoke) {
    window.show();
    if (Notification.isSupported()) {
      workerNotifications=createWorkerNotifications({
        Notification,
        readPending:async()=>{
          const response=await fetch(backend.url+'/api/assistant/worker-notifications',{
            headers:{Authorization:`Bearer ${ownerToken}`},signal:AbortSignal.timeout(3000),redirect:'error',
          });
          if(!response.ok)throw new Error(`HTTP ${response.status}`);
          return response.json();
        },
        openRequest:target=>{
          if(quitting||window.isDestroyed())return;
          if(window.isMinimized())window.restore();
          window.show();
          window.focus();
          const contents=window.webContents;
          const send=()=>{if(!contents.isDestroyed()&&allowed(contents.getURL()))contents.send('apix:worker-request',target);};
          if(contents.isLoadingMainFrame())contents.once('did-finish-load',send);
          else send();
        },
        report:message=>log.write('[notification] '+message+'\n'),
      });
      void workerNotifications.refresh();
      notificationTimer=setInterval(()=>void workerNotifications.refresh(),1500);
    }
  }
  else {
    const report = await window.webContents.executeJavaScript(`(async () => {
      const fixture=${JSON.stringify(process.env.APIX_DESKTOP_SMOKE_PROJECT??'')};
      const request=async(path,body)=>{const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!response.ok)throw new Error(path+' returned '+response.status);return response.json();};
      let projectChecks=null;
      if(fixture){
        const project=await request('/api/projects',{name:'Electron smoke fixture',path:fixture});
        const session=await request('/api/assistant/sessions',{projectId:project.id});
        const base='/api/assistant/sessions/'+session.id;
        const diagnosis=await request(base+'/project-diagnosis');
        const proposal=await request(base+'/npm-proposal',{network:false,writablePaths:['src']});
        const memory=await request('/api/projects/'+project.id+'/memory-state');
        const context=await request(base+'/context');
        const repository=${process.env.APIX_DESKTOP_SMOKE_GIT==='1'}?await request('/api/repositories',{projectId:project.id,name:'Smoke Git',path:fixture}):null;
        projectChecks={diagnosis,runtime:proposal.npm.runtime,network:proposal.npm.network,instructions:memory.instructions.map(file=>file.path),contextInstructions:context.instructions?.map(file=>file.path),repositoryId:repository?.id??null};
      }
      const response = await fetch('/api/snapshot');
      return { title: document.title, bodyLength: document.body.innerText.length,
        apiStatus: response.status, snapshot: typeof await response.json(),
        projectChecks,
        nodeExposed: typeof window.require !== 'undefined' || typeof window.process !== 'undefined',
        desktopWorkerBridge:typeof window.apixDesktop?.onWorkerRequest==='function',
        assets: await Promise.all([...document.querySelectorAll('script[src],link[rel="stylesheet"]')].map(async el => {
          const asset = await fetch(el.src || el.href); return { url: new URL(asset.url).pathname, status: asset.status };
        })) };
    })()`);
    writeFileSync(join(dataDir, 'smoke-result.json'), JSON.stringify({ ...report, rendererErrors, url: backend.url, supervisorPid: backend.supervisorPid }));
    writeFileSync(join(dataDir, 'window.png'), (await window.webContents.capturePage()).toPNG());
    app.quit();
  }
}
