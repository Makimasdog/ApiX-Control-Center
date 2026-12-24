import type {ActivityReport} from '../src/agents/activity-insights.js';
import {html} from './html.js';
import {closeDialog,installDialogMotion,toast} from './ui.js';

type State={projects:{id:string;name:string}[];selectedProjectId:string|null};
type Target={taskId:string;runId?:string}|{assistant:string};
type Report=ActivityReport & {events:(ActivityReport['events'][number]&{projectName:string|null})[];range:{from:string|null;to:string|null};projects:{id:string;name:string}[]};

const kinds:Record<string,string>={task:'创建任务',run:'启动运行',ended:'运行结束',approval:'发起审批',api:'API 请求',settlement:'费用登记'};
const presets=[{key:'all',label:'全部时间'},{key:'7',label:'近 7 天'},{key:'30',label:'近 30 天'},{key:'custom',label:'自定义'}];
const sizes=[20,40,60];
const pageSize=40;
const dayMs=86_400_000;
const number=(n:number|null|undefined)=>n===null||n===undefined?'未知':n.toLocaleString('zh-CN');
const compact=(n:number|null|undefined)=>n===null||n===undefined?'未知':Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1}).format(n);
const money=(n:number|null,currency:string|null)=>n===null?'未知':currency==='USD'?'$'+(n/100).toFixed(2):currency==='CNY'?'¥'+(n/100).toFixed(2):currency+' '+(n/100).toFixed(2);
const tokenTotal=(e:Report['events'][number])=>e.input!==null&&e.output!==null?e.input+e.output:null;
const fmtDateInput=(d:Date)=>{const y=d.getFullYear(),m=String(d.getMonth()+1).padStart(2,'0'),day=String(d.getDate()).padStart(2,'0');return y+'-'+m+'-'+day;};
const fmtTime=(iso:string)=>new Date(iso).toLocaleTimeString('zh-CN',{hour12:false});
const fmtDay=(iso:string)=>{const d=new Date(iso);return (d.getMonth()+1)+'/'+d.getDate();};
const fmtFull=(iso:string)=>new Date(iso).toLocaleString('zh-CN',{hour12:false});
const shortId=(id:string)=>id.length>14?id.slice(0,8)+'…'+id.slice(-4):id;

export function estimateCost(t:ActivityReport['totals'],input:number,output:number){
  if(!t.eligible || !Number.isFinite(input) || !Number.isFinite(output) || input<0 || output<0)return null;
  const amount=(t.estimateInput*input+t.estimateOutput*output)/1_000_000;
  return Number.isFinite(amount)?amount:null;
}

export function presetRange(key:string,now=new Date()):{from:Date|null;to:Date|null}{
  if(key==='all'||key==='custom')return {from:null,to:null};
  const days=Number(key);
  const end=new Date(now.getFullYear(),now.getMonth(),now.getDate(),23,59,59,999);
  const start=new Date(end.getTime()-(days-1)*dayMs);start.setHours(0,0,0,0);
  return {from:start,to:end};
}

// 把后端返回的稀疏日期补齐为连续日序列，趋势图不出现断档错觉。
export function fillDaily(daily:Report['daily'],fromIso:string|null,toIso:string|null,limit=30){
  const map=new Map(daily.map(d=>[d.date,d]));
  const start=new Date(fromIso??Date.now()-(limit-1)*dayMs);
  start.setHours(0,0,0,0);
  const end=new Date(toIso??Date.now());
  end.setHours(0,0,0,0);
  const totalDays=Math.max(1,Math.round((end.getTime()-start.getTime())/dayMs)+1);
  const days=Math.min(totalDays,62);
  const cursor=new Date(end.getTime()-(days-1)*dayMs);
  const out:{date:string;label:string;input:number|null;output:number|null;runs:number;calls:number;failures:number}[]=[];
  for(let i=0;i<days;i++){
    const key=fmtDateInput(cursor);
    const row=map.get(key);
    out.push({date:key,label:(cursor.getMonth()+1)+'/'+cursor.getDate(),input:row?.input??null,output:row?.output??null,runs:row?.runs??0,calls:row?.calls??0,failures:row?.failures??0});
    cursor.setDate(cursor.getDate()+1);
  }
  void start;
  return out;
}

function el<K extends keyof HTMLElementTagNameMap>(tag:K,cls?:string,text?:string){
  const node=document.createElement(tag);
  if(cls)node.className=cls;
  if(text!==undefined)node.textContent=text;
  return node;
}

function statusLabel(status:string,labels:Record<string,string>){
  return status==='settled'?'已结算':labels[status]??status;
}

function traceLabel(e:Report['events'][number]){
  if(e.taskId)return e.kind==='run'||e.kind==='ended'?'查看运行':'查看任务';
  return e.sessionId?'查看对话':'';
}

export function mountActivity(state:()=>State,labels:Record<string,string>,open:(project:string,target:Target)=>Promise<void>,closeNavigation:()=>void){
  const dialog=document.createElement('dialog');
  dialog.id='activity-insights';
  dialog.setAttribute('aria-labelledby','activity-title');
  installDialogMotion(dialog);
  dialog.innerHTML=html`<div class="au-shell">
    <header class="au-head">
      <div class="au-title-wrap">
        <span class="au-kicker">ACTIVITY &amp; USAGE</span>
        <h2 id="activity-title">活动与用量</h2>
        <p class="au-sub">运行只按启动时间计量 · 实测、估算与未知分开呈现</p>
      </div>
      <div class="au-head-actions">
        <button type="button" id="activity-external" class="au-btn au-btn-ghost" aria-haspopup="dialog">接入 · 本机 CLI 与用量</button>
        <button type="button" id="activity-fullscreen" class="au-btn au-btn-ghost" aria-pressed="false" title="切换全屏展开">全屏</button>
        <button type="button" id="activity-close" class="au-btn au-btn-icon" aria-label="关闭" title="关闭 (Esc)">✕</button>
      </div>
    </header>
    <div class="au-body">
      <section class="au-filters" aria-label="筛选条件">
        <div class="au-filter-row">
          <label class="au-field au-field-project"><span>项目范围</span><select data-f="project"><option value="all">全部项目</option></select></label>
          <div class="au-field au-field-range"><span>时间范围</span><div class="au-seg" role="group" aria-label="快捷时间范围">
            <button type="button" data-range="7">近 7 天</button>
            <button type="button" data-range="30">近 30 天</button>
            <button type="button" data-range="all">全部时间</button>
            <button type="button" data-range="custom">自定义</button>
          </div></div>
          <label class="au-field au-date-field" data-custom-date><span>从</span><input type="date" data-f="from" aria-label="开始日期"></label>
          <label class="au-field au-date-field" data-custom-date><span>至（含当天）</span><input type="date" data-f="to" aria-label="结束日期"></label>

          <label class="au-field au-field-search"><span>搜索</span><input type="search" data-f="q" placeholder="运行时 / 模型" maxlength="120"></label>
          <label class="au-field au-field-locate"><span>定位任务 / 运行 ID</span><input type="search" data-f="locate" placeholder="粘贴 ID 跨项目定位" maxlength="200"></label>
          <div class="au-filter-actions">
            <button type="button" id="activity-refresh" class="au-btn au-btn-primary">刷新</button>
            <button type="button" class="au-btn au-btn-ghost" data-f-reset>重置</button>
          </div>
        </div>
        <div class="au-kind-row" role="group" aria-label="事件类型筛选">
          <button type="button" class="au-chip is-active" data-kind="" aria-pressed="true">全部</button>
          <button type="button" class="au-chip" data-kind="run" aria-pressed="false">运行</button>
          <button type="button" class="au-chip" data-kind="api" aria-pressed="false">API 请求</button>
          <button type="button" class="au-chip" data-kind="task" aria-pressed="false">任务</button>
          <button type="button" class="au-chip" data-kind="ended" aria-pressed="false">运行结束</button>
          <button type="button" class="au-chip" data-kind="approval" aria-pressed="false">审批</button>
          <button type="button" class="au-chip" data-kind="settlement" aria-pressed="false">结算</button>
        </div>
        <div class="au-focus" data-focus hidden></div>
      </section>

      <div class="au-banner" data-banner role="status" aria-live="polite"></div>

      <section class="au-summary" aria-label="紧凑摘要">
        <div class="au-kpis" data-kpis></div>
        <details class="au-panel au-cost-panel">
          <summary><span>费用与自定义单价估算</span><span class="au-pill au-pill-actual" data-cost-brief>已结算未知</span></summary>
          <div class="au-cost-body">
            <div data-costs></div>
            <p class="au-note">API 次数包含在本机配置检查时失败的尝试。仅凭次数或本地估算的 Token 无法判断是否扣费，请以供应商账单为准。</p>
            <p class="au-note">已关联运行 <span data-priced>0</span> 次，另含未关联结算 <span data-unlinked>0</span> 笔。按启动时间计量，缓存不另加，缺失不补零。</p>
            <div class="au-estimate-box">
              <div class="au-estimate-head"><strong>自定义单价估算（可选）</strong><span class="au-pill au-pill-est">估算值</span></div>
              <p class="au-note">统一单价，美元 / 百万 Token。仅估算输入输出齐全且费用未知的记录；项目有未关联结算时跳过 API 请求，不计入已结算。</p>
              <div class="au-estimate-inputs">
                <label>输入单价 <input type="number" min="0" step="any" data-est="input" placeholder="例如 2"></label>
                <label>输出单价 <input type="number" min="0" step="any" data-est="output" placeholder="例如 8"></label>
              </div>
              <output class="au-estimate-out" data-est-out>输入两项单价后显示估算</output>
            </div>
          </div>
        </details>
      </section>

      <div class="au-charts">
        <section class="au-panel au-trend-panel">
          <header class="au-panel-head"><div><h3>Token 趋势</h3><p class="au-note">按日观测输入 / 输出，未观测日期留空</p></div><div class="au-legend"><span class="au-dot au-dot-in"></span>输入 <span class="au-dot au-dot-out"></span>输出</div></header>
          <div class="au-trend" data-trend></div>
        </section>
        <section class="au-panel au-dist-panel">
          <header class="au-panel-head"><div><h3>用量分布</h3><p class="au-note">点击条目可筛选</p></div>
            <div class="au-tabs" role="tablist" aria-label="分布维度">
              <button type="button" role="tab" data-dim="byModel" aria-selected="true">模型</button>
              <button type="button" role="tab" data-dim="byProvider" aria-selected="false">供应商</button>
              <button type="button" role="tab" data-dim="byProject" aria-selected="false">项目</button>
            </div>
          </header>
          <div class="au-dist" data-dist></div>
        </section>
      </div>

      <section class="au-panel au-timeline-panel" aria-label="活动时间线">
        <header class="au-timeline-head">
          <div class="au-timeline-title"><h3>活动时间线</h3><span class="au-count" data-total-count>0 条</span></div>
          <div class="au-pager">
            <button type="button" id="activity-prev" class="au-btn au-btn-page">上一页</button>
            <span class="au-page-info" data-page-info>第 1 页</span>
            <button type="button" id="activity-next" class="au-btn au-btn-page">下一页</button>
          </div>
        </header>
        <div class="au-timeline" data-timeline></div>
      </section>
    </div>

    <aside class="au-drawer" data-drawer hidden aria-label="记录详情"></aside>
  </div>`;
  document.body.append(dialog);

  const q=<T extends Element>(sel:string)=>dialog.querySelector<T>(sel)!;
  const projectSel=q<HTMLSelectElement>('[data-f="project"]');
  const fromInput=q<HTMLInputElement>('[data-f="from"]');
  const toInput=q<HTMLInputElement>('[data-f="to"]');
  let kindFilter='';
  const searchInput=q<HTMLInputElement>('[data-f="q"]');
  const locateInput=q<HTMLInputElement>('[data-f="locate"]');
  const estIn=q<HTMLInputElement>('[data-est="input"]');
  const estOut=q<HTMLInputElement>('[data-est="output"]');
  const estResult=q<HTMLOutputElement>('[data-est-out]');
  const kpisBox=q<HTMLElement>('[data-kpis]');
  const banner=q<HTMLElement>('[data-banner]');
  const timelineBox=q<HTMLElement>('[data-timeline]');
  const trendBox=q<HTMLElement>('[data-trend]');
  const distBox=q<HTMLElement>('[data-dist]');
  const prevBtn=q<HTMLButtonElement>('#activity-prev');
  const nextBtn=q<HTMLButtonElement>('#activity-next');
  const focusBar=q<HTMLElement>('[data-focus]');
  const drawer=q<HTMLElement>('[data-drawer]');

  let report:Report|undefined;
  let request:AbortController|undefined;
  let currentPage=1;
  let preset='30';
  let dim:'byModel'|'byProvider'|'byProject'='byModel';
  let taskFocus='',sessionFocus='';
  let selectedKey:string|null=null;
  let openGeneration=0;
  let debounceTimer:ReturnType<typeof setTimeout>|undefined;

  function syncRangeButtons(){
    dialog.querySelectorAll<HTMLButtonElement>('[data-range]').forEach(b=>{
      const active=b.dataset.range===preset;
      b.classList.toggle('is-active',active);
      b.setAttribute('aria-pressed',String(active));
    });
    dialog.querySelectorAll<HTMLElement>('[data-custom-date]').forEach(elm=>{
      elm.classList.toggle('is-visible',preset==='custom');
    });
    fromInput.disabled=toInput.disabled=preset!=='custom';
  }

  function setKind(value:string){
    kindFilter=value;
    dialog.querySelectorAll<HTMLButtonElement>('[data-kind]').forEach(b=>{
      const active=(b.dataset.kind??'')===value;
      b.classList.toggle('is-active',active);
      b.setAttribute('aria-pressed',String(active));
    });
  }

  function applyPreset(key:string,reload=true){
    preset=key;
    if(key!=='custom'){
      const {from,to}=presetRange(key);
      fromInput.value=from?fmtDateInput(from):'';
      toInput.value=to?fmtDateInput(to):'';
    }
    syncRangeButtons();
    if(reload)void load(1);
  }

  function estimate(){
    if(!report){estResult.textContent='正在等待用量数据…';return;}
    const t=report.totals,amount=estimateCost(t,estIn.valueAsNumber,estOut.valueAsNumber);
    estResult.textContent=!t.eligible?'当前筛选没有可估算的记录（需输入输出实测齐全且费用未知）':amount===null?'请输入两项非负单价':`估算 $${amount.toLocaleString('zh-CN',{maximumSignificantDigits:8})} 美元 · 基于 ${t.eligible} 条可估算记录`;
  }

  function renderKpis(r:Report){
    const t=r.totals;
    const cards=[
      {cls:'au-kpi-io',label:'实测输入 Token',value:number(t.input),foot:`已观测 ${t.inputs} / ${t.runs+t.calls} 条用量记录`,pill:'实测',pillCls:'au-pill-actual'},
      {cls:'au-kpi-io',label:'实测输出 Token',value:number(t.output),foot:`已观测 ${t.outputs} / ${t.runs+t.calls} 条用量记录`,pill:'实测',pillCls:'au-pill-actual'},
      {cls:'au-kpi-cache',label:'缓存读取 Token',value:number(t.cached),foot:`已观测 ${t.caches} 次 · 不重复计入总量`,pill:'实测',pillCls:'au-pill-actual'},
      {cls:'au-kpi-unk',label:'未观测到 Token 的记录',value:String(Math.max(t.runs+t.calls-t.inputs,0))+' 条',foot:`运行 ${t.runs} · API ${t.calls} · 失败 ${t.failures} · 待确认 ${t.pendingCalls}`,pill:'未知',pillCls:'au-pill-unknown'},
    ];
    kpisBox.innerHTML=cards.map(c=>html`<article class="au-kpi ${c.cls}"><div class="au-kpi-top"><span>${c.label}</span><span class="au-pill ${c.pillCls}">${c.pill}</span></div><strong class="au-kpi-value">${c.value}</strong><small class="au-kpi-foot">${c.foot}</small></article>`).join('');
    const costBrief=q<HTMLElement>('[data-cost-brief]');
    costBrief.textContent=r.costs.length?r.costs.map(c=>money(c.actual,c.currency)).join(' · '):'已结算：未知';
    costBrief.className='au-pill '+(r.costs.length?'au-pill-actual':'au-pill-unknown');
    q<HTMLElement>('[data-priced]').textContent=String(t.priced);
    q<HTMLElement>('[data-unlinked]').textContent=String(r.costs.reduce((n,c)=>n+c.unlinked,0));
    const costsBox=q<HTMLElement>('[data-costs]');
    costsBox.innerHTML=r.costs.length?r.costs.map(c=>html`<div class="au-cost-row"><span class="au-pill au-pill-actual">已结算 · 实测</span><strong>${money(c.actual,c.currency)}</strong><small>${c.unlinked} 笔未关联运行</small></div>`).join(''):html`<div class="au-cost-row au-cost-empty"><span class="au-pill au-pill-unknown">费用未知</span><span class="au-note">所选范围内没有已结算记录，不显示为 0</span></div>`;
    estimate();
  }

  function renderTrend(r:Report){
    const days=fillDaily(r.daily,r.range.from,r.range.to);
    const maxVal=Math.max(1,...days.map(d=>(d.input??0)+(d.output??0)));
    const labelStep=Math.max(1,Math.ceil(days.length/6));
    trendBox.replaceChildren();
    const chart=el('div','au-trend-chart');
    chart.setAttribute('role','img');
    const totalIn=days.reduce((n,d)=>n+(d.input??0),0),totalOut=days.reduce((n,d)=>n+(d.output??0),0);
    chart.setAttribute('aria-label',`趋势图：共 ${days.length} 天，输入合计 ${totalIn}，输出合计 ${totalOut}`);
    days.forEach(d=>{
      const col=el('div','au-bar-col');
      col.title=d.input===null&&d.output===null&&d.calls===0&&d.runs===0?`${d.date}：无用量记录`:`${d.date} · 输入 ${number(d.input)} · 输出 ${number(d.output)} · 运行 ${d.runs} · API ${d.calls}`;
      const stack=el('div','au-bar-stack');
      if(d.input!==null){
        const seg=el('span','au-bar au-bar-in');
        seg.style.height=Math.max(2,Math.round((d.input/maxVal)*100))+'%';
        stack.append(seg);
      }
      if(d.output!==null){
        const seg=el('span','au-bar au-bar-out');
        seg.style.height=Math.max(1,Math.round((d.output/maxVal)*100))+'%';
        stack.append(seg);
      }
      col.append(stack);
      const idx=days.indexOf(d);
      const showIdx=idx%labelStep===0||idx===days.length-1;
      const lb=el('small','au-bar-label',showIdx?d.label:'');
      col.append(lb);
      chart.append(col);
    });
    trendBox.replaceChildren(chart);
    const caption=el('div','au-trend-foot',days.some(d=>d.input!==null||d.output!==null)?'': '当前范围尚无按日 Token 观测数据（柱高为 0 不代表消耗为 0，请查看时间线详情）');
    if(caption.textContent)trendBox.append(caption);
  }

  function renderDist(r:Report){
    dialog.querySelectorAll<HTMLButtonElement>('[data-dim]').forEach(b=>{
      const active=b.dataset.dim===dim;
      b.classList.toggle('is-active',active);
      b.setAttribute('aria-selected',String(active));
    });
    const list=r.breakdown[dim]??[];
    distBox.replaceChildren();
    if(!list.length){
      distBox.append(el('p','au-empty-mini','当前筛选下暂无可分布的模型 / 运行记录。'));
      return;
    }
    const maxCount=Math.max(1,...list.map(x=>x.count));
    list.slice(0,6).forEach((item,index)=>{
      const rawKey='key' in item?String(item.key??''):'';
      const label=('name' in item&&item.name?String(item.name):null)??(rawKey||'未标明');
      const btn=el('button','au-dist-row'+(selectedKey===label?' is-selected':''));
      btn.type='button';
      btn.dataset.distKey=rawKey;
      const top=el('span','au-dist-top');
      top.append(el('span','au-dist-name',label),el('span','au-dist-val',`${number(item.count)} 次 · 输入 ${compact(item.input)}`));
      const track=el('span','au-dist-track');
      const fill=el('span','au-dist-fill'+(index%3===1?' au-dist-fill-alt':index%3===2?' au-dist-fill-warm':''));
      fill.style.width=Math.max(4,Math.round(item.count/maxCount*100))+'%';
      track.append(fill);
      btn.append(top,track);
      btn.addEventListener('click',()=>{
        if(dim==='byModel'){searchInput.value=rawKey||label;selectedKey=label;}
        else if(dim==='byProject'){projectSel.value=rawKey;selectedKey=label;}
        else{setKind('');searchInput.value=rawKey;selectedKey=label;}
        void load(1);
      });
      distBox.append(btn);
    });
  }

  function renderFocus(){
    const chips:string[]=[];
    if(taskFocus)chips.push('定位任务 '+taskFocus);
    if(sessionFocus)chips.push('定位会话 '+shortId(sessionFocus));
    if(selectedKey)chips.push('已选维度：'+selectedKey);
    focusBar.hidden=!chips.length;
    focusBar.replaceChildren();
    chips.forEach(text=>focusBar.append(el('span','au-focus-chip',text)));
    if(chips.length){
      const clear=el('button','au-btn au-btn-mini','清除定位');
      clear.type='button';
      clear.addEventListener('click',()=>{taskFocus='';sessionFocus='';locateInput.value='';selectedKey='';renderFocus();void load(1);});
      focusBar.append(clear);
    }
  }

  function eventCard(e:Report['events'][number],index:number){
    const card=el('article','au-event'+(selectedFocusId(e)?' is-located':''));
    card.dataset.eventIndex=String(index);
    card.dataset.kind=e.kind;

    const rail=el('div','au-event-rail');
    rail.append(el('time','au-event-time',fmtTime(e.at)),el('span','au-event-day',fmtDay(e.at)));

    const main=el('div','au-event-main');
    const top=el('div','au-event-top');
    const badge=el('span','au-kind au-kind-'+e.kind,kinds[e.kind]??e.kind);
    const title=el('strong','au-event-title',e.label||kinds[e.kind]||e.kind);
    const status=el('span','au-status au-status-'+(['failed','cancelled'].includes(e.status)?'bad':e.status==='completed'||e.status==='settled'?'ok':'plain'),statusLabel(e.status,labels));
    top.append(badge,title,status);

    const meta=el('div','au-event-meta');
    const projectName=e.projectName??state().projects.find(p=>p.id===e.projectId)?.name??'未知项目';
    meta.append(el('span','au-project-chip',projectName));
    if(e.source&&e.source!==e.label)meta.append(el('span','au-meta-text',e.source));
    if(e.model&&e.kind==='api')meta.append(el('span','au-meta-text','模型 '+e.model));
    if(e.kind==='ended'&&e.durationMs!==null)meta.append(el('span','au-meta-text','耗时 '+(e.durationMs>=1000?(e.durationMs/1000).toFixed(1)+' s':e.durationMs+' ms')));

    main.append(top,meta);
    if(e.kind==='run'||e.kind==='api'){
      const usage=el('div','au-event-usage');
      usage.append(
        el('span','au-usage-chip',e.input===null?'输入 未知':'输入 '+number(e.input)),
        el('span','au-usage-chip',e.output===null?'输出 未知':'输出 '+number(e.output)),
        el('span','au-usage-chip au-usage-cache','缓存 '+number(e.cached)),
      );
      if(e.actual!==null)usage.append(el('span','au-pill au-pill-actual',money(e.actual,e.currency)));
      else if(e.estimatedPrompt!==null&&e.input===null)usage.append(el('span','au-pill au-pill-est','估算输入 ~'+compact(e.estimatedPrompt)+' Token'));
      else usage.append(el('span','au-pill au-pill-unknown','费用未知'));
      main.append(usage);
    }else if(e.kind==='settlement'){
      const row=el('div','au-event-usage');row.append(el('span','au-pill au-pill-actual','已结算 '+money(e.actual,e.currency)));main.append(row);
    }

    const side=el('div','au-event-side');
    const action=traceLabel(e);
    if(action){
      const btn=el('button','au-btn au-btn-trace',action);
      btn.type='button';
      btn.dataset.trace=String(index);
      side.append(btn);
    }
    const idBtn=el('button','au-id-btn');
    idBtn.type='button';
    idBtn.title='复制完整编号：'+e.id;
    idBtn.textContent='ID '+shortId(e.id)+' ⧉';
    idBtn.addEventListener('click',ev=>{
      ev.stopPropagation();
      void copyId(e.id);
    });
    const detailBtn=el('button','au-btn au-btn-detail','详情');
    detailBtn.type='button';
    detailBtn.dataset.detail=String(index);
    detailBtn.setAttribute('aria-label','查看详情：'+title.textContent);
    side.append(detailBtn,idBtn);
    card.append(rail,main,side);
    return card;
  }

  function selectedFocusId(e:Report['events'][number]){
    return Boolean((taskFocus&&e.taskId===taskFocus)||(sessionFocus&&e.sessionId===sessionFocus));
  }

  async function copyId(id:string){
    try{
      await navigator.clipboard.writeText(id);
      toast('已复制完整编号');
    }catch{
      toast('当前环境不支持剪贴板，请在详情面板选中复制：'+id);
      openDetailById(id);
    }
  }

  function renderTimeline(r:Report){
    timelineBox.replaceChildren();
    const pageCount=Math.max(1,Math.ceil(r.totals.count/r.size));
    if(currentPage>pageCount){void load(pageCount);return;}
    q<HTMLElement>('[data-total-count]').textContent=r.totals.count.toLocaleString('zh-CN')+' 条';
    q<HTMLElement>('[data-page-info]').textContent='第 '+r.page+' / '+pageCount+' 页';
    prevBtn.disabled=r.page<=1;
    nextBtn.disabled=r.page>=pageCount;
    if(!r.events.length){
      const empty=el('div','au-empty');
      empty.append(el('strong','', '所选范围暂无活动。'),el('p','','可以放宽时间范围、切换「全部项目」或清除筛选条件后重试。'));
      const reset=el('button','au-btn au-btn-primary','清除筛选并重查');
      reset.type='button';
      reset.addEventListener('click',()=>resetFilters());
      const firstDay=new Date();
      firstDay.setDate(firstDay.getDate()-30);
      void firstDay;
      empty.append(reset);
      timelineBox.append(empty);
      return;
    }
    r.events.forEach((e,i)=>timelineBox.append(eventCard(e,i)));
  }

  function openDetailById(id:string){
    if(!report)return;
    const idx=report.events.findIndex(e=>e.id===id);
    if(idx>=0)openDetail(idx);
  }

  function openDetail(index:number){
    if(!report)return;
    const e=report.events[index];
    if(!e)return;
    drawer.replaceChildren();
    const head=el('div','au-drawer-head');
    head.append(el('h3','',kinds[e.kind]??e.kind+' 详情'));
    const close=el('button','au-btn au-btn-icon','✕');
    close.type='button';close.setAttribute('aria-label','关闭详情');
    close.addEventListener('click',()=>{drawer.hidden=true;});
    head.append(close);

    const body=el('div','au-drawer-body');
    const dl=el('dl','au-detail-list');
    const add=(k:string,v:string,mono=false)=>{
      const dt=el('dt','',k),dd=el('dd',mono?'au-mono':'',v);
      dl.append(dt,dd);
    };
    add('时间',fmtFull(e.at));
    add('所属项目',e.projectName??e.projectId);
    add('类型',kinds[e.kind]??e.kind);
    add('状态',statusLabel(e.status,labels));
    add('名称 / 运行时',e.label||'—');
    if(e.source)add('来源',e.source);
    if(e.model)add('模型',e.model);
    if(e.provider)add('供应商',e.provider);
    if(e.kind==='run'||e.kind==='api'){
      add('输入 Token（实测）',e.input===null?'未知（不补零）':number(e.input));
      add('输出 Token（实测）',e.output===null?'未知（不补零）':number(e.output));
      add('缓存 Token（实测）',number(e.cached));
      if(e.usageComplete!==null)add('计量完整性',e.usageComplete?'完整上报':'部分或未完整上报');
      if(e.input===null&&e.estimatedPrompt!==null)add('输入 Token（估算）','~'+number(e.estimatedPrompt)+'（本地预估值，不计入实测合计）');
      add('费用',e.actual!==null?money(e.actual,e.currency)+'（已结算）':'未知（无已结算记录）');
    }
    if(e.durationMs!==null)add('耗时',(e.durationMs/1000).toFixed(2)+' 秒');
    body.append(dl);

    const idRow=el('div','au-detail-id');
    const idBox=el('div','au-detail-id-line');
    const idLabel=el('div','au-detail-id-val au-mono',shortId(e.id));
    idLabel.title='编号已收起，点击「显示编号」查看完整内容';
    const idActions=el('div','au-detail-id-btns');
    let revealed=false;
    const revealBtn=el('button','au-btn au-btn-ghost au-btn-sm','显示编号');
    revealBtn.type='button';
    revealBtn.setAttribute('aria-pressed','false');
    revealBtn.addEventListener('click',()=>{
      revealed=!revealed;
      idLabel.textContent=revealed?e.id:shortId(e.id);
      idLabel.classList.toggle('is-full',revealed);
      revealBtn.textContent=revealed?'隐藏编号':'显示编号';
      revealBtn.setAttribute('aria-pressed',String(revealed));
    });
    const copyBtn=el('button','au-btn au-btn-primary au-btn-sm','复制编号');
    copyBtn.type='button';
    copyBtn.addEventListener('click',()=>void copyId(e.id));
    idActions.append(revealBtn,copyBtn);
    idBox.append(idLabel,idActions);
    idRow.append(idBox);
    body.append(idRow);

    if(e.taskId){
      const locate=el('div','au-detail-locate');
      const focusTask=el('button','au-btn au-btn-ghost','在时间线中只看此任务');
      focusTask.type='button';
      focusTask.addEventListener('click',()=>{taskFocus=e.taskId!;locateInput.value=e.taskId!;searchInput.value='';drawer.hidden=true;renderFocus();void load(1);});
      locate.append(focusTask);
      body.append(locate);
    }

    const foot=el('div','au-drawer-foot');
    const action=traceLabel(e);
    if(action){
      const go=el('button','au-btn au-btn-primary',action);
      go.type='button';
      go.addEventListener('click',()=>{drawer.hidden=true;traceTo(projectIdOf(e),e);});
      foot.append(go);
    }
    drawer.append(head,body,foot);
    drawer.hidden=false;
  }

  function projectIdOf(e:Report['events'][number]){
    return e.projectId||projectSel.value||state().selectedProjectId||'';
  }

  async function traceTo(projectId:string,e:Report['events'][number]){
    const generation=++openGeneration;
    closeDialog(dialog);
    if(!projectId){toast('缺少来源项目，无法跳转');return;}
    const target:Target=e.taskId?{taskId:e.taskId,runId:e.kind==='run'||e.kind==='ended'?e.id:undefined}:e.sessionId?{assistant:e.sessionId}:{taskId:''};
    if(!('taskId' in target&&target.taskId)&&!('assistant' in target)){toast('该记录没有可跳转的目标');return;}
    await open(projectId,target);
    void generation;
  }

  function setBanner(kind:'info'|'error'|'loading',title:string,desc?:string,retry=false){
    banner.dataset.kind=kind;
    banner.replaceChildren();
    const icon=el('span','au-banner-icon',kind==='error'?'!':kind==='loading'?'…':'i');
    const text=el('div','au-banner-text');
    text.append(el('strong','',title));
    if(desc)text.append(el('span','',desc));
    banner.append(icon,text);
    if(retry){
      const btn=el('button','au-btn au-btn-primary au-btn-sm','重试');
      btn.type='button';
      btn.dataset.retry='1';
      btn.addEventListener('click',()=>void load(currentPage));
      banner.append(btn);
    }
  }

  async function load(page=currentPage){
    request?.abort();
    const controller=request=new AbortController();
    currentPage=page;
    banner.hidden=false;
    prevBtn.disabled=nextBtn.disabled=true;

    if(!projectSel.value){setBanner('info','暂无项目','请先创建项目后再查看活动。');renderEmptyAll();return;}
    if(!fromInput.validity.valid||!toInput.validity.valid||(preset==='custom'&&fromInput.value&&toInput.value&&fromInput.value>toInput.value)){
      setBanner('error','日期范围无效','请选择有效日期，且结束日期不能早于开始日期。');return;
    }
    setBanner('loading','正在读取活动与用量…');
    timelineBox.setAttribute('aria-busy','true');
    try{
      const params=new URLSearchParams({projectId:projectSel.value,page:String(page),size:String(pageSize),tzOffsetMinutes:String(-new Date().getTimezoneOffset())});
      if(fromInput.value)params.set('from',new Date(fromInput.value+'T00:00').toISOString());
      if(toInput.value){const until=new Date(toInput.value+'T00:00');until.setDate(until.getDate()+1);params.set('to',until.toISOString());}
      if(kindFilter)params.set('kind',kindFilter);
      if(searchInput.value.trim())params.set('q',searchInput.value.trim());
      if(taskFocus)params.set('taskId',taskFocus);
      if(sessionFocus)params.set('sessionId',sessionFocus);
      const response=await fetch('/api/activity-insights?'+params.toString(),{signal:controller.signal});
      const payload=await response.json().catch(()=>({})) as Partial<Report>&{error?:string};
      if(!response.ok)throw new Error(payload.error||'HTTP '+response.status);
      if(controller.signal.aborted)return;
      report=payload as Report;
      banner.hidden=true;
      timelineBox.removeAttribute('aria-busy');
      renderFocus();
      renderKpis(report);
      renderTrend(report);
      renderDist(report);
      renderTimeline(report);
    }catch(err){
      if(controller.signal.aborted)return;
      timelineBox.removeAttribute('aria-busy');
      const msg=err instanceof Error?err.message:'未知错误';
      report=undefined;
      renderEmptyAll();
      setBanner('error','活动与用量读取失败',msg+'。可检查本地服务后重试，已保留当前筛选。',true);
    }
  }

  function renderEmptyAll(){
    kpisBox.innerHTML='';
    trendBox.textContent='';
    distBox.textContent='';
    timelineBox.replaceChildren();
    prevBtn.disabled=nextBtn.disabled=true;
    q<HTMLElement>('[data-page-info]').textContent='第 0 / 0 页';
    q<HTMLElement>('[data-total-count]').textContent='读取失败';
    estimate();
  }

  function populateProjects(preferredId?:string){
    const {projects,selectedProjectId}=state();
    projectSel.replaceChildren(new Option('全部项目（跨项目汇总）','all'));
    projects.forEach(p=>projectSel.append(new Option(p.name,p.id)));
    const wanted=preferredId===undefined?(selectedProjectId||'all'):(preferredId||'all');
    projectSel.value=projects.some(p=>p.id===wanted)?wanted:'all';
  }

  function resetFilters(){
    setKind('');searchInput.value='';locateInput.value='';
    taskFocus='';sessionFocus='';selectedKey='';
    projectSel.value=state().selectedProjectId||'all';
    applyPreset('30',false);
    renderFocus();
    void load(1);
  }

  // 项目筛选框保持全弹窗唯一 <select> 以外的其它下拉可用性：external-agents 不会介入本弹窗。
  dialog.querySelectorAll<HTMLButtonElement>('[data-range]').forEach(b=>{
    b.addEventListener('click',()=>applyPreset(b.dataset.range!));
  });
  fromInput.addEventListener('change',()=>{if(fromInput.value&&toInput.value&&fromInput.value>toInput.value){setBanner('error','日期范围无效','开始日期不能晚于结束日期。');return;}void load(1);});
  toInput.addEventListener('change',()=>fromInput.dispatchEvent(new Event('change')));
  projectSel.addEventListener('change',()=>{taskFocus='';sessionFocus='';renderFocus();void load(1);});
  dialog.querySelectorAll<HTMLButtonElement>('[data-kind]').forEach(b=>{
    b.addEventListener('click',()=>{setKind(b.dataset.kind??'');void load(1);});
  });
  searchInput.addEventListener('input',()=>{clearTimeout(debounceTimer);debounceTimer=setTimeout(()=>void load(1),300);});
  locateInput.addEventListener('input',()=>{
    clearTimeout(debounceTimer);
    debounceTimer=setTimeout(()=>{
      taskFocus=locateInput.value.trim();
      renderFocus();
      void load(1);
    },320);
  });
  locateInput.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();taskFocus=locateInput.value.trim();clearTimeout(debounceTimer);renderFocus();void load(1);}});
  q('[data-f-reset]').addEventListener('click',()=>resetFilters());
  q('#activity-refresh').addEventListener('click',()=>void load(currentPage));
  q('#activity-close').addEventListener('click',()=>closeDialog(dialog));
  const fsBtn=q<HTMLButtonElement>('#activity-fullscreen');
  fsBtn.addEventListener('click',()=>{
    const on=dialog.classList.toggle('is-fullscreen');
    fsBtn.setAttribute('aria-pressed',String(on));
    fsBtn.textContent=on?'退出全屏':'全屏';
  });
  prevBtn.addEventListener('click',()=>void load(currentPage-1));
  nextBtn.addEventListener('click',()=>void load(currentPage+1));
  estIn.addEventListener('input',estimate);
  estOut.addEventListener('input',estimate);
  dialog.querySelectorAll<HTMLButtonElement>('[data-dim]').forEach(b=>{
    b.addEventListener('click',()=>{dim=b.dataset.dim as typeof dim;selectedKey='';if(report)renderDist(report);});
  });
  timelineBox.addEventListener('click',event=>{
    const target=event.target as Element;
    const trace=target.closest<HTMLButtonElement>('[data-trace]');
    if(trace&&report){const e=report.events[Number(trace.dataset.trace)]!;void traceTo(projectIdOf(e),e);return;}
    const detail=target.closest<HTMLButtonElement>('[data-detail]');
    if(detail){openDetail(Number(detail.dataset.detail));return;}
    const card=target.closest<HTMLElement>('.au-event');
    if(card)openDetail(Number(card.dataset.eventIndex));
  });
  dialog.addEventListener('click',event=>{
    if(event.target===dialog)closeDialog(dialog);
  });
  dialog.onclose=()=>{request?.abort();drawer.hidden=true;};

  const locateHandler=(event:Event)=>{
    const detail=(event as CustomEvent<{projectId?:string;taskId?:string;sessionId?:string;runId?:string}>).detail??{};
    api.openFor(detail);
  };
  document.addEventListener('apix:open-activity-locate',locateHandler);

  document.querySelector('#activity-open')!.addEventListener('click',()=>{
    closeNavigation();
    populateProjects();
    preset='30';
    applyPreset('30',false);
    taskFocus='';sessionFocus='';selectedKey='';
    renderFocus();
    drawer.hidden=true;
    dialog.showModal();
    void load(1);
  });

  // 暴露给「定位具体任务 / 运行 / 会话」调用，同时保留默认入口不变。
  const api = {
    openFor(scope:{projectId?:string;taskId?:string;sessionId?:string;runId?:string}){
      populateProjects(scope.projectId??'all');
      setKind('');searchInput.value='';
      taskFocus=scope.taskId||scope.runId||'';
      sessionFocus=scope.sessionId||'';
      applyPreset('all',false);
      renderFocus();
      drawer.hidden=true;
      dialog.showModal();
      void load(1);
    },
  };
  return api;
}
