import {html} from './html.js';

export type Executor = {
  id:string; name:string; runtime:string; backend:string; executable:string;
  discovered:boolean; available:boolean; authorized:boolean; version:number; identity:string|null;
  source:'manual'|'owner'|'revoked'|'changed'|'none';
};

export function executorControls(executors:Executor[]) {
  const items = executors.filter(e=>e.available || e.version || e.discovered).map(e=>{
    const origin = e.discovered ? '自动发现' : e.source==='manual' ? '手动配置' : '已登记';
    const status = e.authorized ? '已授权' : e.source==='changed' ? '身份已变，请重新核对' : e.source==='revoked' ? '已撤销' : '未授权';
    const revoke = e.authorized || e.source==='changed';
    const grant = !e.authorized && e.available;
    return html`<div><strong>${e.name}</strong> · ${e.runtime} / ${e.backend} · ${origin} · ${e.available?'可用':'不可用'} · ${status}<p>${e.executable}</p>`
      + (grant ? html`<button type="button" class="outline-button" data-executor="${e.id}" data-allow="yes">授权本项目</button>` : '')
      + (revoke ? html`<button type="button" class="outline-button" data-executor="${e.id}" data-allow="no">撤销授权</button>` : '') + '</div>';
  });
  return '<section><h4>执行器授权</h4><p>自动发现的连接需单独授权。授权后可在本项目执行任务和直聊，仍受审批与预算限制。撤销会阻止后续启动，已启动的任务需另行停止。</p>' + (items.join('') || '<p>尚无可用执行器，请先在外部连接中扫描。</p>') + '</section>';
}
