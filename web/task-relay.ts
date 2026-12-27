export interface RelayPreview {
  source: string;
  draft: string;
  fingerprint: string;
  redactionCount: number;
  target: string;
  maxLength: number;
  plan: boolean;
  mandatory: string;
}

export function editRelay(preview: RelayPreview): Promise<string | null> {
  const dialog = document.createElement('dialog');
  dialog.className = 'task-relay-dialog';
  dialog.setAttribute('aria-labelledby', 'relay-title');
  dialog.innerHTML = `<form method="dialog">
    <h2 id="relay-title">跨 Agent 接力预览</h2>
    <p data-source></p>
    <p data-warning></p>
    <textarea aria-label="编辑接力内容" rows="15" required></textarea>
    <section hidden><strong>以下约束将随正文发送，不能删除</strong><pre style="white-space:pre-wrap;overflow-wrap:anywhere"></pre></section>
    <p data-count role="status"></p>
    <label><input type="checkbox" required> <span></span></label>
    <div class="wv-btn-row"><button class="outline-button" value="cancel" formnovalidate>取消</button>
    <button class="primary-button" value="send" disabled>授权接力</button></div>
  </form>`;
  const area = dialog.querySelector('textarea')!;
  const consent = dialog.querySelector('input')!;
  const send = dialog.querySelector<HTMLButtonElement>('[value="send"]')!;
  dialog.querySelector('[data-source]')!.textContent = preview.source;
  dialog.querySelector('[data-warning]')!.textContent = `已自动脱敏 ${preview.redactionCount} 处，请复核敏感信息和文件归属。${preview.plan ? '将沿用原计划与工作区，授权后可直接启动。' : '将新建会话，保留原对话，启动前还需审批。'}`;
  dialog.querySelector('label span')!.textContent = `我已核对内容，授权 ${preview.target} 按项目权限接手，可能读写文件并产生费用。`;
  if (preview.mandatory) {
    dialog.querySelector('section')!.hidden = false;
    dialog.querySelector('pre')!.textContent = preview.mandatory;
  }
  area.value = preview.draft;
  function update() {
    const left = preview.maxLength - area.value.length;
    dialog.querySelector('[data-count]')!.textContent = left < 0 ? `请删减 ${-left} 字后再授权` : `还可输入 ${left} 字`;
    send.disabled = !consent.checked || !area.value.trim() || left < 0;
  }
  area.oninput = () => { consent.checked = false; update(); };
  consent.onchange = update;
  update();
  document.body.append(dialog);
  dialog.showModal();
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'send' && !send.disabled ? area.value : null);
    };
  });
}
