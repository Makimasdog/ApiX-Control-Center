import {html} from './html.js';
// 冻结交付的行级差异文本以「@@ line N @@」开头，其后每行以 +、- 或空格标记增删上下文；其他文本（元数据说明、截断兜底）保持原样。
function diffBlock(diff:string){
 if(!/^@@ line \d+ @@/.test(diff))return html`<pre>${diff}</pre>`;
 return '<pre class="delivery-diff">'+diff.split('\n').map(line=>{const kind=line.startsWith('+')?'add':line.startsWith('-')?'del':'context';return html`<span class="delivery-diff-line delivery-diff-${kind}">${line}</span>`;}).join('\n')+'</pre>';
}
export function diffStat(diff:any){
 if(typeof diff!=='string'||!/^@@ line \d+ @@(?:\r?\n|$)/.test(diff))return null;
 let added=0,removed=0;
 for(const line of diff.split('\n').slice(1)){
  if(line.startsWith('+'))added++;
  else if(line.startsWith('-'))removed++;
 }
 return {added,removed};
}
// 长哈希（指纹、快照 manifest、文件 sha256）对普通用户没有信息量，统一收成前 8 位；非哈希文本保持原样。
function hashText(value:unknown){
 const raw=typeof value==='string'?value.trim():value===null||value===undefined?'':String(value);
 if(!raw)return '';
 return /^[0-9a-f]{16,}$/i.test(raw)?raw.slice(0,8)+'…':raw;
}
export function deliveryView(review:any,busy:boolean, historical=false){
 if(!review?.task)return '<p>旧会话缺少任务基线。在对话中发送「下一任务：」和新目标即可开始记录交付。</p>';
 const d=review.latestDelivery;let output=html`<p><strong>${review.task.description}</strong></p><small>任务 ${review.task.id}</small>`;
 if(review.history?.length)output+='<details><summary>任务与交付历史</summary>'+review.history.map((h:any)=>html`<button class="text-action" data-delivery-history="${h.id}">${h.description} · v${h.version}</button>`).join('')+'</details><div id="delivery-history-view"></div>';
 if(!d)return output+'<p>尚未生成冻结交付；代码与检查就绪后会显示审阅版本。</p>';
 const status=({awaiting_review:'待审阅',changes_requested:'已请求修改',accepted:'已验收',stale:'版本过期'} as Record<string,string>)[d.status]??d.status;
 // 基线与冻结快照都用短哈希，并直接说明两者是否一致——避免"哈希看起来一样却说没有变更"的表述矛盾。
 const baselineText=hashText(d.baselineVersion)||'不适用',frozenText=hashText(d.manifest)||'只读说明';
 const verificationLabel=({verified:'可信检查通过',needs_review:'待核对',unverified:'尚缺可信检查',failed:'可信检查未通过',unknown:'检查结果未知',not_required:'无需代码检查'} as Record<string,string>)[String(d.verification?.verificationStatus??'')]??String(d.verification?.verificationStatus??'');
 output+=html`<article data-reviewed-delivery="${d.id}"><h4>交付 v${d.version} · ${status}</h4><code>${d.id}</code><p>${d.staleReason??(d.requiresVerification?'代码交付 · '+(verificationLabel||'待核对'):'只读说明 · 无需代码检查')}</p><p>范围：${d.scope?.included}；排除 ${d.scope?.excluded?.join('、')??'未冻结代码'}</p><p>基线快照 ${baselineText} → 冻结快照 ${frozenText}${baselineText===frozenText&&hashText(d.manifest)?'（两者一致，此版本冻结时没有新的文件变化）':''}</p>`;
 for(const f of d.netChanges){const stat=diffStat(f.diff);output+=html`<details><summary>${f.path} · ${f.kind} · ${f.source==='agent_file_operations'?'文件工具已知操作':'未归属 / 外部变化'}${stat?` · +${stat.added} −${stat.removed}`:''}</summary><p>${hashText(f.beforeSha256)||'不存在'} → ${hashText(f.afterSha256)||'不存在'}</p>`+diffBlock(f.diff) + (f.diffComplete?'':'<p>差异不完整，请读取冻结内容或核对元数据。</p>') + (['before','after'].filter(side=>side==='before'?f.beforeSha256:f.afterSha256).map(side=>html`<button class="text-action" data-delivery-file="${f.path}" data-delivery-id="${d.id}" data-delivery-version="${d.version}" data-side="${side}">${side==='before'?'读取冻结修改前':'读取冻结修改后'}</button>`).join('')) + html`</details>`;}
 // 净变更为空只说明"这个冻结版本相对它的基线没有差异"，不等于本会话没有改动。
 if(!d.netChanges.length)output+=d.status==='stale'
  ?'<p>这个冻结版本相对它的基线没有文件差异；此后工作区又发生了变化，这些变化不计入该版本，请在下方「本会话文件改动」中核对。</p>'
  :'<p>这个冻结版本相对它的基线没有文件差异；冻结之后的新改动不计入该版本，请在下方「本会话文件改动」中核对，历史操作可在「差异记录」中查看。</p>';
 for(const c of d.verification.checks??[])if(c)output+=html`<details><summary>可信检查 ${c.checkId} · ${c.passed?'通过':'未通过'}</summary><p>代码 ${hashText(c.projectFingerprint)||'未记录'} · 契约 ${hashText(c.checkContractVersion)||'未记录'}</p><p>执行完整 ${c.executionComplete} · 证据保存 ${c.evidencePersisted} · 日志${c.log?.complete?'完整':'不完整'}</p>` + (c.operationId?html`<button class="text-action" data-command-log="${c.operationId}" data-log-channel="stderr" data-log-mode="tail">检查 stderr 尾部</button><button class="text-action" data-command-log="${c.operationId}" data-log-channel="stdout" data-log-mode="tail">检查 stdout 尾部</button>`:'') + html`</details>`;
 for(const c of d.verification.checks??[])if(c?.npmValidation)output+=html`<details><summary>源码快照、依赖准备与本次产物</summary><pre>${JSON.stringify(c.npmValidation,null,2)}</pre></details>`;
 if(d.historicalAcceptance)output+=d.historicalAcceptance.source==='apix'?'<p>该版本由 ApiX 依据项目批准的检查验收；当前状态以上方重新核对结果为准。</p>':'<p>该版本有历史验收记录；当前版本状态以上方重新核对结果为准。</p>';
 for(const f of d.feedback)output+=html`<blockquote>${f.comment}</blockquote>`;
 if(historical)return output+'</article>';
 for(const r of review.independentReports??[]){
  output+=html`<details open><summary>独立审查 v${r.deliveryVersion} · ${r.content}</summary><small>开发 ${r.developer} · 只读审查 ${r.reviewer} · 调用 ${r.calls} · 返工 ${r.repairs}</small>`;
  for(const f of r.findings)output+=html`<p>${({high:'高',medium:'中',low:'低'} as Record<string,string>)[f.severity]} · ${f.path} · ${f.reason}</p>`;
  output+='</details>';
 }
 if(review.independentActive)output+='<button type="button" data-delivery-action="stop_review">停止独立审查与返工</button>';
 else if(!busy&&d.status==='awaiting_review'&&d.requiresVerification)output+=html`<details><summary>独立审查与自动返工</summary>
  <p>将任务、冻结差异和检查证据发送至当前服务的另一模型，可能计费。中高严重度退回原开发会话，沿用现有权限。低严重度仅提示，最终由你验收。</p>
  <label>只读审查模型 ID<input id="review-model" maxlength="128" placeholder="未参与开发的模型"></label>
  <label>最多返工次数（0 仅审查）<input id="review-repairs" type="number" min="0" max="3" value="0"></label>
  <label>模型调用预算（含返工）<input id="review-budget" type="number" min="1" max="40" value="12"></label>
  <button type="button" data-delivery-action="independent" data-delivery-id="${d.id}" data-delivery-version="${d.version}">启动本次独立审查</button></details>`;
 output+=html`<label>修改意见<textarea id="delivery-feedback" maxlength="4000" aria-label="本任务修改意见"></textarea></label><div><button type="button" class="outline-button" data-delivery-action="request_changes" data-delivery-id="${d.id}" data-delivery-version="${d.version}" ${busy?'disabled':''}>保存修改意见</button><button type="button" class="primary-button" data-delivery-action="accept" data-delivery-id="${d.id}" data-delivery-version="${d.version}" ${busy||d.status==='stale'||d.status==='changes_requested'||d.status==='accepted'?'disabled':''}>${d.requiresVerification?'确认验收此版本':'确认接收此说明'}</button></div>` + html`<div><button type="button" class="outline-button" id="delivery-continue" ${busy?'disabled':''}>继续修改</button><button type="button" class="outline-button" id="delivery-next-task" aria-controls="assistant-task-form" ${busy?'disabled':''}>开始下一项任务</button></div></article>`;
 return output;
}
