import type {RelayPreview} from '../src/coordination/team-relay/types.js';

type Ready = Extract<RelayPreview,{kind:'relay'}>;
interface Options {
  preview: RelayPreview;
  onConfirm: (preview:Ready)=>Promise<void> | void;
}

const labels = {rate_limit:'触发限流',quota_exceeded:'额度耗尽',provider_error_repeated:'执行器或模型连续报错',
  stalled:'运行停滞',test_failure_repeated:'连续测试失败',other:'其他故障'};

export function mountTeamRelayPanel(container:HTMLElement, {preview,onConfirm}:Options) {
  const panel = document.createElement('section');
  panel.setAttribute('aria-label','主动接力');
  panel.style.overflowWrap = 'anywhere';
  container.replaceChildren(panel);
  function line<K extends keyof HTMLElementTagNameMap>(tag:K,text:string) {
    const el = document.createElement(tag);
    el.textContent = text;
    panel.append(el);
    return el;
  }
  if (preview.kind !== 'relay') {
    line('h3',preview.kind === 'manual_required' ? '需要人工处理' : '暂不建议接力');
    line('p',preview.reason);
    if (preview.kind === 'manual_required') for (const detail of preview.details) line('p',detail);
    return;
  }
  const summary = preview.handoffSummary;
  line('h3',`${labels[summary.failure]} · 已尝试 ${summary.attempts} 次`);
  line('p',summary.evidence);
  for (const c of preview.candidates) {
    line('strong',`${c.employeeId === preview.employeeId ? '推荐接手' : '备选'} · ${c.label}`);
    line('p',[...c.reasons,...c.warnings].join(' · '));
  }
  line('h4','交接内容');
  line('pre',[preview.source,preview.draft,preview.mandatory].filter(Boolean).join('\n\n')).style.whiteSpace = 'pre-wrap';
  line('p',`${preview.confirmReason}。接手者可按项目权限读写文件，可能产生费用。请核对文件归属和敏感内容。`);
  const button = line('button','确认接力');
  button.type = 'button';
  button.className = 'primary-button';
  const status = line('p','');
  status.setAttribute('role','status');
  button.onclick = async ()=>{
    button.disabled = true;
    status.textContent = '正在复核授权…';
    try {
      await onConfirm(preview);
      status.textContent = '已提交接力请求，请查看任务状态。';
    } catch {
      status.textContent = '未确认提交结果，请刷新任务状态并重新预览。';
    }
  };
}
