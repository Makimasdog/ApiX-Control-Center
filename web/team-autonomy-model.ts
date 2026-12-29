import type {TeamPhase} from '../src/coordination/team/contracts.js';
export const labels:Record<TeamPhase,string>={draft:'草稿',planning:'规划中',awaiting_confirmation:'等待确认',running:'执行中',repairing:'返工中',recovering:'恢复中',reviewing:'交叉审查',paused:'已暂停',awaiting_decision:'等你决定',awaiting_delivery:'待交付',stopped:'已停止'};
export const escapeText=(v:unknown)=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
export type Api=<T>(path:string,body?:unknown)=>Promise<T>;
export type Capabilities={available:boolean;employees?:{id:string;name:string}[];modules:Record<string,boolean>};
export function cost(value:number|null,currency:string){return value===null?'费用未知 / 未报告':value+' '+currency+'（执行费用，最小单位）';}
