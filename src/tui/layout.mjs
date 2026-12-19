import {stripVTControlCharacters} from 'node:util';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {sep} from 'node:path';
import {transcript} from './transcript.mjs';

const segments=new Intl.Segmenter('zh',{granularity:'grapheme'});
const wide=/[\p{Emoji_Presentation}\uFE0F\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;
const size=s=>wide.test(s)?2:/^[\p{Mark}\p{Cf}]+$/u.test(s)?0:1;
export const safe=text=>stripVTControlCharacters(String(text??'')).replace(/\p{Cc}/gu,c=>c==='\n'||c==='\t'?c:'');
export function cells(text){
  let total=0;
  for(const {segment} of segments.segment(stripVTControlCharacters(text)))total+=size(segment);
  return total;
}
export function fit(text,n){
  if(n<=0)return '';
  const s=safe(text).replace(/\s/g,' ');
  let width=0,cut=0;
  for(const {segment,index} of segments.segment(s)){
    width+=size(segment);
    if(width>n)return s.slice(0,cut)+'…';
    if(width<n)cut=index+segment.length;
  }
  return s;
}
const labels={idle:'就绪',running:'执行中',waiting_user:'等待确认',waiting_agents:'等待协作',completed:'已完成',attention:'待检查',stopped:'已停止',solo:'独立',manager:'协调',hybrid:'混合',ask_approval:'逐次审批',full_access:'完全访问',read_only:'只读'};
export const label=value=>labels[value]??value;
const pad=(s,n)=>s+' '.repeat(Math.max(0,n-cells(s)));
export function layout({paint,width,state,out}){
  const muted=s=>paint('90',s),accent=s=>paint('1;36',s);
  let branch='';
  function welcome(){
    const w=Math.min(104,width());
    try{branch=safe(execFileSync('git',['branch','--show-current'],{encoding:'utf8',windowsHide:true,timeout:750,stdio:['ignore','pipe','ignore']})).trim();}catch{/* 普通文件夹也能对话。 */}
    const home=homedir()+sep;
    const path=state.path?.startsWith(home)?'~'+sep+state.path.slice(home.length):state.path;
    const project=state.project||'当前项目';
    const service=state.port?'本机 '+state.port:'';
    const id='#'+state.session.slice(0,8);
    const model=state.model||'/model 选择模型';
    const rows=[];
    const emblem=w>=68&&out.rows>=17?['  ▄█▄   ',' ▟▀ ▀▙  ',' ▀   ▀  ']:[];
    function row(left,right='',style=''){
      const tail=fit(right,Math.max(0,Math.floor(w*0.48)));
      const mark=emblem[rows.length]||'';
      const room=Math.max(0,w-2-cells(tail)-cells(mark));
      const value=fit(left,room);
      const rail=rows.length===2&&state.policy==='full_access'?paint('1;33',tail):muted(tail);
      rows.push(' '+(mark?paint(rows.length===2?'1;34':'1;36',mark):'')+(style?paint(style,value):value)+' '.repeat(room-cells(value)+1)+rail);
    }
    row((emblem.length?'ApiX':'◆ ApiX')+(w>36&&state.version?'  v'+state.version:''),[w>45?id:'',service].filter(Boolean).join('  ·  '),'1;36');
    row(project,branch&&w>38?'⑂ '+branch:'','1');
    row(model,w>46?label(state.policy)||'':'','36');
    if(w>=64&&out.rows>=17){
      const shortened=path&&cells(path)>w-3?'…'+sep+path.split(sep).slice(-2).join(sep):path;
      if(shortened)row(shortened,'','90');
      row('快速开始   /model 换模型   /sessions 续聊','/keys 快捷键','90');
    }else if(out.rows>=12)row('/ 命令   @ 文件',w>=38?'/sessions 续聊':'','90');
    return '\n'+rows.join('\n')+'\n';
  }
  function footer(){
    const w=width();
    const status='● '+label(state.status||'idle');
    if(w<24)return ' '+accent(fit(status,w-1));
    const ctx=state.occupancy&&state.occupancy!=='—'?'ctx '+state.occupancy:
      Number(state.contextWindow)>0?Math.round(Number(state.contextWindow)/1000)+'k ctx':'';
    const tokens=state.tokens&&state.tokens!=='0'?'Σ '+state.tokens+' tok':'';
    const stats=[[tokens,'90'],[state.rate,'36']];
    const model=[(state.model||'/model')+(state.effort?' ['+state.effort+']':''),'1'];
    const policy=[label(state.policy),state.policy==='full_access'?'1;33':'36'];
    const parts=[...(w<60?[...stats,policy,model]:[model,policy,...stats]),[ctx,'90'],
      [state.agent&&state.agent!=='ApiX'?state.agent:'','36'],[label(state.team),'90'],[branch?'⑂ '+branch:'','90']];
    const available=w-cells(status)-3;
    let left='';
    for(const [item,style] of parts){
      if(!item)continue;
      const text=fit(item,Math.max(12,Math.floor(w*0.34)));
      const next=(left?muted(' · '):'')+paint(style,text);
      if(cells(left+next)<=available)left+=next;
    }
    return ' '+pad(left,w-cells(status)-2)+paint(['attention','waiting_user','stopped'].includes(state.status)?'33':'32',status);
  }
  function message(role,text){
    const body=safe(text).trimEnd();
    const indent=s=>s.replaceAll('\n','\n    ');
    if(role==='user')return `\n ${accent('❯')}  ${paint('1',indent(body))}\n`;
    if(role==='tool'){
      const failed=body.endsWith('失败'),done=body.endsWith('完成');
      return ` ${paint(failed?'31':done?'32':'33',failed?'×':done?'✓':'↳')} ${paint(failed?'31':'3;90',indent(body))}\n`;
    }
    if(role==='error')return ` ${paint('1;31','!')}  ${indent(body)}\n`;
    if(role!=='assistant')return ` ${muted('·')}  ${indent(body)}\n`;
    return `\n${transcript({paint,cells,width})(body)}\n`;
  }
  return {welcome,footer,message};
}
