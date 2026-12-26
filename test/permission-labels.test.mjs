/**
 * ISS-011 / ISS-019.2 回归：执行权限文案集中映射、三处显示一致、提升权限确认与取消不写入。
 *
 * 覆盖：
 *   1. 集中映射：主对话下拉（紧凑短标签）、应用设置与工作流编排（完整术语）来自同一份表，术语不打架。
 *   2. 未知枚举一律落可读兜底，绝不把 ask / allow / deny / none 之类的英文枚举原样回显给用户。
 *   3. 提升确认：只有受限档位（只读 / 逐次确认）切到「自动执行」才需要确认；降级与同级直接放行。
 *   4. 取消守卫：确认被取消时下拉回到原档、不标记待保存（因此不会 POST /api/permissions）。
 *   5. 确认文案本身讲清作用范围与后果，并说明取消不会写入权限变更。
 *   6. 三处源码都从 permission-labels 取文案，且不再残留旧标签。
 *
 * 需要先构建 dist：npm run build（本测试从 dist/web 引入）。
 * 运行：node --test test/permission-labels.test.mjs
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  PERMISSION_MODE_ORDER,
  acceptanceStatusLabel,
  escalationConfirmMessage,
  isPermissionMode,
  needsEscalationConfirm,
  permissionDecisionLabel,
  permissionLabel,
  permissionLabels,
  permissionNotes,
  permissionOption,
  permissionShortLabel,
  permissionShortLabels,
  projectScopeNote,
  resolveModeChange,
} from '../dist/web/permission-labels.js';

const web = join(dirname(fileURLToPath(import.meta.url)),'..','web');
const read = name => readFileSync(join(web,name),'utf8');

test('三处权限显示共用同一套术语：长标签包含紧凑短标签，档位齐全',()=>{
  for(const mode of ['full_access','ask_approval','read_only']){
    assert.equal(typeof permissionLabels[mode],'string');
    assert.equal(typeof permissionShortLabels[mode],'string');
    assert.ok(permissionLabels[mode].includes(permissionShortLabels[mode]),`${mode} 的长短标签应是同一术语：${permissionLabels[mode]} / ${permissionShortLabels[mode]}`);
    assert.ok(permissionNotes[mode].length>8,`${mode} 应有可读后果说明`);
  }
  assert.equal(permissionLabels.inherit,'继承员工项目权限');
  assert.deepEqual([...PERMISSION_MODE_ORDER].sort(),['ask_approval','full_access','read_only']);
  assert.equal(isPermissionMode('full_access'),true);
  assert.equal(isPermissionMode('inherit'),false);
  assert.equal(isPermissionMode('ask'),false);
});

test('未知枚举不回显英文：标签一律落可读兜底',()=>{
  assert.equal(permissionLabel('ask'),'未查询到');
  assert.equal(permissionLabel('allow'),'未查询到');
  assert.equal(permissionLabel(undefined),'未查询到');
  assert.equal(permissionShortLabel('none','未知'),'未知');
  assert.equal(permissionDecisionLabel('none'),'未查询到');
  assert.equal(permissionDecisionLabel('allow'),permissionShortLabels.full_access);
  assert.equal(permissionDecisionLabel('ask'),permissionShortLabels.ask_approval);
  assert.equal(permissionDecisionLabel('deny'),permissionShortLabels.read_only);
  assert.equal(acceptanceStatusLabel('rejected'),'已退回修改');
  assert.equal(acceptanceStatusLabel(undefined),'尚未验收');
  assert.equal(acceptanceStatusLabel('weird'),'尚未验收');
  // 任何映射结果都不应直接等于原英文枚举值。
  for(const value of ['allow','ask','deny','none','accepted','rejected']){
    assert.notEqual(permissionDecisionLabel(value),value);
    assert.notEqual(acceptanceStatusLabel(value),value);
  }
});

test('主对话下拉用紧凑短标签，完整术语放悬停提示',()=>{
  const html=permissionOption('ask_approval',true);
  assert.match(html,/^<option value="ask_approval" selected title="/);
  assert.ok(html.includes(`>${permissionShortLabels.ask_approval}</option>`),'可见文本应是紧凑短标签');
  assert.ok(html.includes(permissionLabels.ask_approval),'完整术语应在 title 里保留');
  assert.equal(permissionShortLabels.ask_approval.length<permissionLabels.ask_approval.length,true,'短标签必须更短，避免窄屏被裁切');
  const disabled=permissionOption('read_only',false,true);
  assert.match(disabled,/disabled title=|title="[^"]*">/);
  assert.ok(disabled.includes(' disabled'));
  assert.ok(!disabled.includes(' selected'));
});

test('只有受限档位切到自动执行才需要确认，降级与同级直接放行',()=>{
  assert.equal(needsEscalationConfirm('read_only','full_access'),true);
  assert.equal(needsEscalationConfirm('ask_approval','full_access'),true);
  assert.equal(needsEscalationConfirm('full_access','full_access'),false);
  assert.equal(needsEscalationConfirm('full_access','ask_approval'),false);
  assert.equal(needsEscalationConfirm('full_access','read_only'),false);
  assert.equal(needsEscalationConfirm('ask_approval','read_only'),false);
  assert.equal(needsEscalationConfirm('read_only','ask_approval'),false);
  assert.equal(needsEscalationConfirm('','full_access'),false);
});

test('确认文案讲清来源档位、后果与取消语义',()=>{
  const message=escalationConfirmMessage('ask_approval');
  assert.ok(message.includes(`「${permissionLabels.ask_approval}」`),'必须写出当前档位');
  assert.ok(message.includes(`「${permissionLabels.full_access}」`),'必须写出目标档位');
  assert.ok(message.includes(permissionLabels.full_access));
  assert.match(message,/修改文件|运行命令/);
  assert.match(message,/费用/);
  assert.match(message,/项目级授权|应用设置/);
  assert.match(message,/取消/);
  assert.match(message,/不会写入任何权限变更/);
  // 只读同样走同一条确认，且换掉来源档位名。
  const fromReadOnly=escalationConfirmMessage('read_only');
  assert.ok(fromReadOnly.includes(`「${permissionLabels.read_only}」`));
  assert.notEqual(fromReadOnly,message);
  assert.match(projectScopeNote,/当前项目/);
  assert.match(projectScopeNote,/项目执行方式/);
  assert.match(projectScopeNote,/下次发送|发送消息/);
});

test('取消提升：下拉回到原档且不标记待保存，因此不会写入权限',()=>{
  const asked=[];
  const cancelled=resolveModeChange('ask_approval','full_access',message=>{asked.push(message);return false;});
  assert.deepEqual(asked,[escalationConfirmMessage('ask_approval')],'取消路径必须问过一次确认');
  assert.equal(cancelled.mode,'ask_approval','取消后下拉应回到原档');
  assert.equal(cancelled.confirmed,'ask_approval','确认基准不变');
  assert.equal(cancelled.dirty,false,'取消不得标记待保存，调用方据此跳过 POST /api/permissions');
  assert.equal(cancelled.asked,true);

  const accepted=resolveModeChange('ask_approval','full_access',()=>true);
  assert.equal(accepted.mode,'full_access');
  assert.equal(accepted.confirmed,'full_access');
  assert.equal(accepted.dirty,true,'确认后才允许提交权限变更');
  assert.equal(accepted.asked,true);

  // 降级不需要确认，回调一次都不该被调用。
  let calls=0;
  const downgraded=resolveModeChange('full_access','read_only',()=>{calls++;return false;});
  assert.equal(calls,0);
  assert.equal(downgraded.mode,'read_only');
  assert.equal(downgraded.dirty,true);
  assert.equal(downgraded.asked,false);

  // 只读直接切自动执行也要确认；取消后仍停在只读。
  const readOnlyCancel=resolveModeChange('read_only','full_access',()=>false);
  assert.equal(readOnlyCancel.mode,'read_only');
  assert.equal(readOnlyCancel.dirty,false);

  // 服务端是自动执行时，主对话先切到只读（未发送，dirty=true），再尝试提权并取消：
  // 必须停在只读，且 dirty 保持 true，防止刷新事件把待应用的受限选择覆盖回自动执行。
  const pendingReadOnly=resolveModeChange('full_access','read_only',()=>false,false);
  assert.equal(pendingReadOnly.mode,'read_only');
  assert.equal(pendingReadOnly.dirty,true);
  const cancelAfterPending=resolveModeChange(pendingReadOnly.confirmed,'full_access',()=>false,pendingReadOnly.dirty);
  assert.equal(cancelAfterPending.mode,'read_only');
  assert.equal(cancelAfterPending.confirmed,'read_only');
  assert.equal(cancelAfterPending.dirty,true,'取消提升不得丢掉先前尚未应用的受限选择');
  assert.equal(cancelAfterPending.asked,true);
});

test('三处显示都从集中映射取文案，源码里不再残留旧标签',()=>{
  const assistant=read('assistant.ts'),coordinator=read('coordinator.ts'),flowBuilder=read('flow-builder.ts');
  for(const [name,source] of [['assistant.ts',assistant],['coordinator.ts',coordinator],['flow-builder.ts',flowBuilder]]){
    assert.match(source,/permission-labels\.js/,`${name} 必须从集中映射引入权限文案`);
    for(const stale of ['请求批准','只读规划','需要审批','完全访问:']){
      assert.equal(source.includes(stale),false,`${name} 仍残留旧标签「${stale}」`);
    }
  }
  // 主对话下拉的选项由集中映射生成，不在模板里另写一份。
  assert.match(assistant,/executionMode\.innerHTML=PERMISSION_MODE_ORDER\.map/);
  assert.match(assistant,/resolveModeChange\(confirmedMode,next/);
  // 取消路径不置 modeDirty：modeDirty 只由 resolveModeChange 的结果赋值。
  assert.match(assistant,/modeDirty=outcome\.dirty/);
  // 应用设置的项目执行方式与角色权限都走 modeOptions。
  assert.match(coordinator,/function modeOptions\(mode: Mode\) \{ return \(\['ask_approval','full_access','read_only'\] as Mode\[\]\)/);
  assert.match(coordinator,/\$\{permissionLabels\[v\]\}/);
  // 工作流编排的权限上限、生效权限、验收状态都用集中映射。
  assert.match(flowBuilder,/permissionLabel\(currentEmp\?\.mode\)/);
  assert.match(flowBuilder,/permissionDecisionLabel\(n\.effectivePermission \?\? n\.permissionDecision\)/);
  assert.match(flowBuilder,/acceptanceStatusLabel\(n\.acceptanceStatus\)/);
});

test('审批详情给人类摘要与工具名徽标分段，原始参数单独成块',()=>{
  const assistant=read('assistant.ts');
  // 摘要与工具名徽标是两个元素，中间有分隔，不粘连成一串。
  assert.match(assistant,/<strong>\$\{toolSummary\(p\.tool\)\}<\/strong><small class="approval-tool-name">/);
  assert.match(assistant,/工具：\$\{p\.tool\?\?'未知工具'\}/);
  // 原始参数以 JSON 独立展示。
  assert.match(assistant,/<pre>\$\{JSON\.stringify\(p\.args,null,2\)\}<\/pre>/);
  // 写给模型的工具说明不再当 UI 描述，只在折叠区里保留。
  assert.match(assistant,/<details class="approval-tool-raw"><summary>模型可见的工具说明<\/summary>/);
  const css=readFileSync(join(web,'styles','assistant.css'),'utf8');
  assert.match(css,/\.approval-tool-name\{[^}]*border:/,'工具名徽标必须有边框分隔');
  assert.match(css,/#assistant-options>pre\{[^}]*border-left:/,'参数块必须与上方内容分隔');
});
