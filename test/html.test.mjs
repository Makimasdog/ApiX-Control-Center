import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ESLint} from 'eslint';
import {html,escapeHtml} from '../dist/web/html.js';
import {assistantTimeline,escapeAssistant} from '../dist/web/assistant-view.js';
import {deliveryView} from '../dist/web/delivery-view.js';
import {recoveryForm} from '../dist/web/execution-view.js';
import {readinessView} from '../dist/web/readiness.js';
import {rendererFixture} from './renderer-fixture.mjs';
import {autonomySummary} from '../dist/web/autonomy-view.js';
import {taskEventList} from '../dist/web/task-events.js';

test('html escapes text and quoted attributes, including markup-looking input',()=>{
  const payload='"><img src=x onerror="window.pwned=1"> & \'text\'';
  const escaped='&quot;&gt;&lt;img src=x onerror=&quot;window.pwned=1&quot;&gt; &amp; &#39;text&#39;';
  assert.equal(html`<p title="${payload}">${payload}</p>`,`<p title="${escaped}">${escaped}</p>`);
  assert.equal(html`<p>${'&lt;script&gt;'}</p>`,'<p>&amp;lt;script&amp;gt;</p>');
});

test('html preserves false and zero, handles absent values and composes escaped fragments',()=>{
  assert.equal(html`${null}|${undefined}|${0}|${false}`,'||0|false');
  const items=['<first>','second & third'].map(value=>html`<li>${value}</li>`).join('');
  assert.equal('<ul>'+items+'</ul>','<ul><li>&lt;first&gt;</li><li>second &amp; third</li></ul>');
  // An already rendered string stays untrusted when interpolated again.
  assert.equal(html`${html`<b>${'hello'}</b>`}`,'&lt;b&gt;hello&lt;/b&gt;');
});

test('the legacy escapeAssistant export uses the shared leaf implementation',()=>{
  assert.equal(escapeAssistant,escapeHtml);
  for(const value of [null,undefined,false,0,'<>&"\''])assert.equal(escapeAssistant(value),html`${value}`);
});

test('all migrated views enforce the innerHTML guard without legacy exemptions',async()=>{
  const eslint=new ESLint();
  assert.equal(await eslint.isPathIgnored('.tmp-review/dist/web/knowledge.js'),true);
  for(const file of ['knowledge.ts','agent-os.js','assistant.ts','autonomy-view.ts','conversation-model.ts','coordinator.ts','employee-settings.ts','mcp-settings.ts','project-picker.ts','provider-center.ts','scheduling-view.ts','task-events.ts','workflow-graph.ts','assistant-view.ts','delivery-view.ts','execution-view.ts','readiness.ts','chat-history.ts','employee.ts','overview.ts']){
    const filePath='web/'+file;
    assert.equal(await eslint.isPathIgnored(filePath),false);
    const [unsafe]=await eslint.lintText('element.innerHTML = `<p>${value}</p>`;',{filePath});
    assert(unsafe.messages.some(message=>message.ruleId==='no-restricted-syntax'&&message.severity===2),filePath);
    const [safe]=await eslint.lintText('element.innerHTML = html`<p>${value}</p>`;',{filePath});
    assert.equal(safe.errorCount,0,filePath);
  }
});

test('timeline keeps real citation and evidence controls without turning surrounding data into markup',()=>{
  const f=rendererFixture('"><img src=x onerror="window.p9Injected=1"> & quote');
  const output=assistantTimeline(f.timeline);
  assert.equal((output.match(/data-kb-citation=/g)??[]).length,2);
  assert(output.includes('data-kb-citation="'+f.citation+'"'));
  assert(output.includes('data-output-reference="&quot;&gt;&lt;img'));
  assert(output.includes('data-command-log="&quot;&gt;&lt;img'));
  assert(output.includes('日志不完整：未采集'));
  assert(output.includes('+0 / −'));
  assert(!output.includes('&amp;lt;img'));
  assert(!output.includes('<img'));
  assert.equal(assistantTimeline([{id:1,role:'system',kind:'message',body:{content:'.'}}]),'');
  assert(assistantTimeline([{id:1,role:'user',kind:'message',body:{content:'.'}}]).includes('<div class="chat-content">.</div>'));
});

test('delivery, recovery and readiness keep controls, guards and escaped detail branches',()=>{
  const f=rendererFixture('"><img src=x onerror="window.p9Injected=1"> & quote');
  const outputs=[deliveryView(f.review,false),recoveryForm(f.recovery,f.recoveryTask,f.employees,true),readinessView(f.readiness)];
  for(const output of outputs){assert(!output.includes('<img'));assert(!output.includes('&amp;lt;img'));assert(output.includes('&lt;img'));}
  assert(outputs[0].includes('data-delivery-version="0"'));
  assert(outputs[0].includes('源码快照、依赖准备与本次产物'));
  assert(outputs[0].includes('<blockquote>'));
  assert.match(outputs[0],/data-delivery-action="accept"[^>]* disabled/);
  assert(outputs[1].includes('name="confirmedStopped" required'));
  assert(outputs[1].includes('name="reviewed" required'));
  assert(outputs[2].includes('data-setup-action="model"'));
  assert.equal((outputs[2].match(/data-setup-action=/g)??[]).length,1);
});

test('delivery diff marks add, delete and context lines, keeps raw characters and leaves unrecognised text and truncation notices alone',()=>{
  const base=rendererFixture('x'),view=(diff,complete=true)=>deliveryView({...base.review,latestDelivery:{...base.review.latestDelivery,netChanges:[{...base.review.latestDelivery.netChanges[0],diff,diffComplete:complete}]}},false);
  const hostile='@@ line 3 @@\n-<img src=x onerror="p9()"> & \'quote\'\n+<script>p9()</script>\n context <b>&';
  const output=view(hostile);
  assert.match(output,/<pre class="delivery-diff">/);
  assert.match(output,/<span class="delivery-diff-line delivery-diff-context">@@ line 3 @@<\/span>/);
  assert.match(output,/<span class="delivery-diff-line delivery-diff-del">-&lt;img src=x onerror=&quot;p9\(\)&quot;&gt; &amp; &#39;quote&#39;<\/span>/);
  assert.match(output,/<span class="delivery-diff-line delivery-diff-add">\+&lt;script&gt;p9\(\)&lt;\/script&gt;<\/span>/);
  assert.match(output,/<span class="delivery-diff-line delivery-diff-context"> context &lt;b&gt;&amp;<\/span>/);
  assert(!output.includes('<img'));assert(!output.includes('<script>'));
  // Truncation only clears diffComplete; the partial text keeps its original prefix characters and stays selectable.
  const truncated=view('@@ line 1 @@\n+a\n-b'.repeat(200)+'\n+cut of',false);
  assert(truncated.includes('差异不完整，请读取冻结内容或核对元数据。'));
  assert.match(truncated,/<span class="delivery-diff-line delivery-diff-add">\+a<\/span>/);assert.match(truncated,/<span class="delivery-diff-line delivery-diff-del">-b<\/span>/);
  for(const plain of ['仅有元数据：二进制或超出文本预算','跨度超过有界 diff 预算；请读取冻结的修改前后内容','不是差异的说明 <tag>']){
    const markup=view(plain,false).match(/<pre>[\s\S]*?<\/pre>/)?.[0];
    assert(markup);
    assert.equal(markup,html`<pre>${plain}</pre>`);assert(!markup.includes('delivery-diff-line'));
  }
  const added=deliveryView({...base.review,latestDelivery:{...base.review.latestDelivery,netChanges:[{...base.review.latestDelivery.netChanges[0],diff:'@@ line 1 @@\n+<x>'}]}},false);
  assert(added.includes('<span class="delivery-diff-line delivery-diff-add">+&lt;x&gt;</span>'));
});

test('delivery diff (F1): only a @@ line N @@ head enables row wrapping; every other text and empty diffs render untouched and escaped',()=>{
  const base=rendererFixture('x'),change=base.review.latestDelivery.netChanges[0];
  const blockOf=diff=>{const output=deliveryView({...base.review,latestDelivery:{...base.review.latestDelivery,netChanges:[{...change,diff,diffComplete:true}]}},false);return {output,block:output.match(/<pre[\s\S]*?<\/pre>/)?.[0]};};
  // 1) Only the head decides. Anything else is one untouched <pre>, with no row wrappers anywhere.
  for(const unrecognised of ['','\n','\r\n',' \n ','a\n+b','说明\n@@ line 1 @@\n+a','@@ 1 @@\n+a','@@ line one @@\n+a',' @@@ line 1 @@\n+a','@@ line -1 @@\n+a']){
    const {output,block}=blockOf(unrecognised);
    assert(block);assert.equal(block,html`<pre>${unrecognised}</pre>`,JSON.stringify(unrecognised));
    assert(!output.includes('delivery-diff'));
  }
  // 5) Empty diffs match the pre-change behaviour exactly (<pre>${diff}</pre>): no decorated shell, nothing added or dropped.
  for(const empty of ['','\n','\r\n']){
    const {output,block}=blockOf(empty);assert(block);
    assert.equal(block,html`<pre>${empty}</pre>`);
    assert(!output.includes('delivery-diff'));
  }
  // 2) Rows without + - or a space keep their whole text, byte for byte, and only ever count as context.
  const lines=['@@ line 12 @@',' keep <em>&amp;</em>','-\t- x <b>y</b>','+\t+ z "q" \'a\'','@@ line 9 @@','\tTab first','No marker at all','   ','','last'];
  const {block}=blockOf(lines.join('\n'));
  // Expectations are driven line by line from the input, so the check does not depend on a regex that could span rows.
  assert.equal(block,'<pre class="delivery-diff">'+lines.map(line=>html`<span class="delivery-diff-line delivery-diff-${line.startsWith('+')?'add':line.startsWith('-')?'del':'context'}">${line}</span>`).join('\n')+'</pre>');
  assert.equal((block.match(/<span /g)??[]).length,lines.length,'one wrapper per input line, none swallowed or merged');
  // 3) All text is escaped through the template: each special character shows up only as its entity, so no tag can form.
  // The row text is read back out of the product markup, so this checks what the view really emitted.
  const rowText=block.slice('<pre class="delivery-diff">'.length,-'</pre>'.length).split('\n').map(row=>row.replace(/^<span class="delivery-diff-line delivery-diff-(context|add|del)">/,'').replace(/<\/span>$/,'')).join('');
  assert.equal(rowText,lines.map(line=>html`${line}`).join(''));
  for(const special of ['<','>','"',"'",'<em>','</em>','<b>y</b>']){
    assert(rowText.includes(html`${special}`),special);assert(!rowText.includes(special),special);
  }
  assert(rowText.includes('&amp;amp;'),'a literal entity in the source is escaped once more');assert(!rowText.includes('&amp;lt;'));
  assert(!/<[a-z/!]/i.test(rowText));assert(!/[<>"]/.test(rowText));
  // 4) Each special character and tag fragment on its own, in every row kind and in an unrecognised block.
  for(const piece of ['<div onclick="x()">','a & b','it\'s "q"','<script>p9()</script>','</pre><img src=x onerror=p9()>']){
    for(const prefix of ['+','-',' ','']){
      // The marked block must contain exactly the escaped prefix+piece as one row; the unrecognised block exactly the escaped piece.
      const marked=blockOf('@@ line 1 @@\n'+prefix+piece).block,plain=blockOf(piece).block;
      assert(marked.includes(html`>${prefix+piece}</span>`),JSON.stringify([prefix,piece]));
      assert.equal(plain,html`<pre>${piece}</pre>`);
      for(const markup of [marked,plain]){assert(!markup.includes(piece),JSON.stringify([prefix,piece]));assert(!/<(div|script|img)\b/.test(markup));}
    }
  }
});

test('delivery file summaries show diff line counts only for parseable line diffs',()=>{
  const review=diff=>({task:{id:'t',description:'d'},latestDelivery:{id:'d',version:1,status:'awaiting_review',requiresVerification:true,scope:{included:'x',excluded:[]},baselineVersion:1,manifest:'m',netChanges:[{path:'src/a.ts',kind:'modified',source:'agent_file_operations',beforeSha256:'before',afterSha256:'after',diff,diffComplete:true}],verification:{verificationStatus:'passed',checks:[]},feedback:[]}});
  const summary=diff=>deliveryView(review(diff),false);
  const multi='@@ line 1 @@\n context\n+added\n-removed\n@@ line 9 @@\n+added again\n-removed again\n context';
  assert(summary(multi).includes('<summary>src/a.ts · modified · 文件工具已知操作 · +2 −2</summary>'));
  for(const diff of ['','跨度超过有界 diff 预算；请读取冻结的修改前后内容','not a diff\n+looks added\n-removed'])
    assert(summary(diff).includes('<summary>src/a.ts · modified · 文件工具已知操作</summary>'));
  const special='@@ line 1 @@\n+<img src=x onerror="window.diffInjected=1">\n-<b>&</b>';
  const output=summary(special);
  assert(output.includes(' · +1 −1</summary>'));
  assert(output.includes('&lt;img src=x onerror=&quot;window.diffInjected=1&quot;&gt;'));
  assert(!output.includes('<img'));
  assert(!output.includes('&amp;lt;img'));
});

test('autonomy and event fragments preserve nested markup while escaping every data field',()=>{
  const payload='"><img src=x onerror="window.pwned=1"> & quote';
  const output=autonomySummary({state:'attention',reason:payload,architecture:{summary:payload,digest:payload,modules:[{name:payload,difficulty:3,risk:'high',paths:[payload],dependsOn:[],acceptance:[payload],checkIds:[],interfaces:{},dataStructures:{},workload:{}}]},checks:[{status:'failed',task_id:payload,fingerprint:payload,body:{text:payload}}],repairs:[{attempt:1,status:'blocked',employee_id:payload,instruction:payload}]});
  assert(output.includes('<details><summary>'));
  assert(output.includes('<p role="alert">&quot;&gt;&lt;img'));
  assert(!output.includes('<img'));
  assert(!output.includes('&amp;lt;img'));
  const events=taskEventList([{kind:payload,created_at:'2026-10-25T00:00:00Z',payload}]);
  assert(events.includes('<details class="run-group run-group--unknown"'));
  assert(events.includes('data-run-group="event:1"'));
  assert(events.includes('&lt;img'));
  assert(!events.includes('<img'));
});

test('assistant timeline renders fenced code blocks and blockquotes while escaping HTML',()=>{
  const content=[
    '> 引用内容 <img src=x onerror="p9()">',
    '',
    '```ts',
    'const x = "<script>alert(1)</script>";',
    '- not a list',
    '```',
  ].join('\n');
  const output=assistantTimeline([{id:1,role:'assistant',kind:'message',body:{content,textFormat:'markdown'}}]);
  assert(output.includes('<blockquote class="md-blockquote">'));
  assert(output.includes('&lt;img src=x onerror=&quot;p9()&quot;&gt;'));
  assert(output.includes('<div class="md-code-block">'));
  assert(output.includes('<span class="md-code-lang">ts</span>'));
  assert(output.includes('data-copy-code'));
  assert(output.includes('<pre class="md-code-pre"><code>const x = &quot;&lt;script&gt;alert(1)&lt;/script&gt;&quot;;\n- not a list</code></pre>'));
  assert(!output.includes('<script>'));
  assert(!output.includes('<img'));
});

test('ISS-006 assistant answers render markdown by default without a stored textFormat',()=>{
  const content=[
    '**先确认现状**，再运行 `npm test`。',
    '',
    '## 结论',
    '',
    '- 列表项 <img src=x onerror="p9()">',
    '- **加粗列表**',
    '',
    '```text',
    '<script>alert(1)</script>',
    '```',
  ].join('\n');
  // 助手 answer 事件只写 {content}，不依赖前端 checkbox，也不要求事件自带 textFormat。
  const output=assistantTimeline([{id:1,role:'assistant',kind:'answer',body:{content}}]);
  assert(output.includes('<strong>先确认现状</strong>'));
  assert(output.includes('<code class="inline-code">npm test</code>'));
  assert(output.includes('<h4 class="md-heading">结论</h4>'));
  assert(output.includes('<ul class="md-list"><li>列表项 &lt;img src=x onerror=&quot;p9()&quot;&gt;</li><li><strong>加粗列表</strong></li></ul>'));
  assert(output.includes('<div class="md-code-block">'));
  assert(output.includes('<span class="md-code-lang">text</span>'));
  assert(output.includes('<pre class="md-code-pre"><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>'));
  // 裸露的 Markdown 语法不再原样出现，危险标签一个都不落地。
  assert(!output.includes('**先确认现状**'));
  assert(!output.includes('<script'));
  assert(!output.includes('<img'));
  assert(!output.includes('&amp;lt;'));
});

test('ISS-006 markdown mode keeps escaping hostile input in every block type',()=>{
  const payload='<img src=x onerror="window.p9=1">';
  const content=[
    '# 标题 '+payload,
    '段落 **加粗 '+payload+'** 与 `内联 '+payload+'`',
    '- 列表 '+payload,
    '1. 有序 '+payload,
    '> 引用 '+payload,
    '```html',
    payload+'<script>window.p9=2</script>',
    '```',
  ].join('\n');
  const output=assistantTimeline([{id:1,role:'assistant',kind:'answer',body:{content}}]);
  for(const tag of ['<img','<script','<svg','onerror="'])assert(!output.includes(tag),tag);
  assert(output.includes('&lt;img src=x onerror=&quot;window.p9=1&quot;&gt;'));
  assert(output.includes('&lt;script&gt;window.p9=2&lt;/script&gt;'));
  assert(!output.includes('&amp;lt;'));
});

test('ISS-006 user message format, streaming draft and explicit plain text keep original behavior',()=>{
  // 用户消息默认仍是纯文本，勾选 Markdown 才解析（#assistant-markdown 只管用户消息）。
  const plain=assistantTimeline([{id:1,role:'user',kind:'message',body:{content:'**粗体**'}}]);
  assert(plain.includes('<div class="chat-content">**粗体**</div>'));
  const markdown=assistantTimeline([{id:1,role:'user',kind:'message',body:{content:'**粗体**',textFormat:'markdown'}}]);
  assert(markdown.includes('<strong>粗体</strong>'));
  assert(!markdown.includes('**粗体**'));
  // 流式草稿保持纯文本，不在增量阶段解析 Markdown。
  const live=assistantTimeline([],[],'',{live:{text:'**正在流式输出**',busy:true}});
  assert(live.includes('**正在流式输出**'));
  assert(!live.includes('<strong>'));
  // 事件显式声明纯文本时以事件为准。
  const explicit=assistantTimeline([{id:1,role:'assistant',kind:'answer',body:{content:'**保持原文**',textFormat:'plain'}}]);
  assert(explicit.includes('**保持原文**'));
});
