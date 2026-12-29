import type { ReviewDecision, ReviewReport } from '../src/coordination/team-review/types.js';

export function mountTeamReviewPanel(container: HTMLElement, options: { reports: ReviewReport[]; decision: ReviewDecision }) {
  const { reports, decision } = options;
  const doc = container.ownerDocument;
  const panel = doc.createElement('section');
  panel.style.overflowWrap = 'anywhere';
  panel.setAttribute('aria-label', '交叉审查');
  const title = doc.createElement('h3');
  title.textContent = { pass: '审查通过', repair: '需要返工', arbitrate: '升级人工仲裁' }[decision.kind];
  panel.append(title);
  if (decision.kind === 'arbitrate' && decision.reason) {
    const reason = doc.createElement('p');
    reason.textContent = decision.reason;
    panel.append(reason);
  }
  for (const r of reports) {
    const card = doc.createElement('article');
    const heading = doc.createElement('h4');
    heading.textContent = [r.reviewerId, r.lens, r.model || '模型未知'].join(' · ');
    const summary = doc.createElement('p');
    const verdict = { approve: '认可', changes_requested: '请求修改', inconclusive: '无法判断' }[r.verdict];
    const independence = { distinct: '与作者不同模型', unknown: '独立性未核实', same_model: '与作者同模型' }[r.independence];
    summary.textContent = [r.rawValid ? verdict : '审查无效', independence, r.summary].join(' · ');
    const fingerprint = doc.createElement('code');
    fingerprint.textContent = '证据指纹 ' + r.evidenceFingerprint;
    const list = doc.createElement('ul');
    for (const f of [...r.findings].sort((a, b) => a.severity.localeCompare(b.severity))) {
      const item = doc.createElement('li');
      const location = doc.createElement('strong');
      location.textContent = `${f.severity} ${f.path}${f.line === undefined ? '' : ':' + f.line}`;
      const detail = doc.createElement('div');
      detail.textContent = `证据 ${f.evidence} · 建议 ${f.recommendation}`;
      item.append(location, detail);
      list.append(item);
    }
    card.append(heading, summary, fingerprint, list);
    panel.append(card);
  }
  container.replaceChildren(panel);
  return () => panel.remove();
}
