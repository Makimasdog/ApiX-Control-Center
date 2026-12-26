/**
 * ISS-011：主对话从受限档位切到「自动执行」时会弹一次 window.confirm 做提升权限确认。
 *
 * 验收脚本不能用全局 page.on('dialog', d => d.accept()) 一把梭：那会把意外弹窗一起吞掉，
 * 等于把「提升权限必须由用户点头」这条安全断言作废。这里只接受文案确为
 * 「提升为「自动执行（完全访问）」…选择「取消」将保持…」的 confirm，其余弹窗一律拒绝并记录。
 */
import assert from 'node:assert/strict';

const ESCALATION = /提升为「自动执行（完全访问）」/;
const CANCEL_NOTE = /选择「取消」将保持/;

export function watchEscalationConfirm(page) {
  const accepted = [];
  const dismissed = [];
  const unexpected = [];
  let pendingDismiss = 0;
  const handler = async dialog => {
    const message = dialog.message();
    if (dialog.type() === 'confirm' && ESCALATION.test(message) && CANCEL_NOTE.test(message)) {
      if (pendingDismiss > 0) {
        pendingDismiss--;
        dismissed.push(message);
        await dialog.dismiss();
        return;
      }
      accepted.push(message);
      await dialog.accept();
      return;
    }
    unexpected.push({type: dialog.type(), message});
    await dialog.dismiss();
  };
  page.on('dialog', handler);
  return {
    accepted,
    dismissed,
    unexpected,
    /** 让下一次提升确认点「取消」，用于验证取消后不写入任何权限变更。 */
    dismissNext() {
      pendingDismiss++;
    },
    assertNoUnexpected() {
      assert.deepEqual(unexpected, [], `出现非提升权限确认的弹窗：${JSON.stringify(unexpected)}`);
    },
    dispose() {
      page.off('dialog', handler);
    },
  };
}
