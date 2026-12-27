import type { DispatchSample } from '../src/coordination/dispatch-history.js';
import { html } from './html.js';

export type DispatchOption={employeeId:string;model:string|null;sample?:DispatchSample};
type Actor={id:string;name:string};

export function dispatchChoices(samples:DispatchSample[]) {
  const currencies=new Set(samples.flatMap(s=>s.currency?[s.currency]:[]));
  const priced=currencies.size===1?samples.filter(s=>s.averageMinor!==null):[];
  const complete=priced.filter(s=>s.averageMs!==null);
  const quality=(s:DispatchSample)=>s.accepted/s.samples;
  const duration=(s:DispatchSample)=>s.averageMs!;
  const cost=(s:DispatchSample)=>s.averageMinor!;
  // 只在三项都可用的候选之间计算名次，相同值并列。
  const rankSum=(s:DispatchSample)=>complete.reduce((sum,t)=>sum+Number(quality(t)>quality(s))+Number(duration(t)<duration(s))+Number(cost(t)<cost(s)),0);
  function best(label:string,reason:string,pool:DispatchSample[],score:(s:DispatchSample)=>number) {
    if(pool.length<2)return {label,reason:'可比候选不足两人',winners:[]};
    const min=Math.min(...pool.map(score));
    return {label,reason,winners:pool.filter(s=>score(s)===min)};
  }
  const mixed=currencies.size>1?'币种不同，无法比较':'';
  return [best('效果','人工通过率最高',samples,s=>-quality(s)),
    best('速度','平均运行时间最短',samples.filter(s=>s.averageMs!==null),duration),
    best('成本','平均结算费用最低',priced,cost),best('均衡','三项等权，名次之和最小',complete,rankSum)]
    .map((choice,index)=>index>=2 && mixed?{...choice,reason:mixed}:choice);
}

export function dispatchPanel(kind:string,options:DispatchOption[],actors:Actor[]) {
  const names=new Map(actors.map(a=>[a.id,a.name]));
  const available=options.filter(o=>names.has(o.employeeId));
  const choices=dispatchChoices(available.flatMap(o=>o.sample?[o.sample]:[]));
  const buttons=choices.map(c=>html`<p><strong>${c.label}</strong> · ${c.reason} `+
    c.winners.map(s=>html`<button type="button" class="outline-button" data-pick-worker="${s.employeeId}">选用 ${names.get(s.employeeId)}</button>`).join(' ')+ '</p>').join('');
  const rows=available.map(({employeeId,model,sample:s})=>{
    const speed=s?.averageMs!=null?`${s.averageMs.toFixed(0)} 毫秒（${s.timed} 次）`:'缺时长';
    const cost=s?.averageMinor!=null?`${s.averageMinor.toFixed(2)} ${s.currency} 最小单位（${s.priced} 次）`:s?.priced?'多币种不可比':'缺结算';
    return html`<p>${names.get(employeeId)} · ${model??'模型未知'} · ${s?.samples??0} 次人工验收 · ${s?`通过 ${s.accepted}/${s.samples}`:'缺验收'} · 平均 ${speed} · ${cost}</p>`;
  }).join('');
  return html`<details data-dispatch><summary>本项目历史推荐 · ${kind} · ${available.filter(o=>o.sample).length} 人有样本</summary><p>按人工验收的运行比较，样本少时仅供参考。可在角色栏手动覆盖，保存计划后再批准。</p>`+buttons+rows+'</details>';
}
