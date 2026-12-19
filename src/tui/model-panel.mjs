import {emitKeypressEvents} from 'node:readline';
import {cells,fit,safe} from './layout.mjs';

const plain=(_,text)=>text;
const clean=text=>safe(text).replace(/\s+/gu,' ');
const pad=(text,width)=>text+' '.repeat(Math.max(0,width-cells(text)));
const start=(pos,count,height)=>Math.max(0,Math.min(pos-Math.floor(height/2),count-height));

function initial(models){
  const groups=new Map(),categories=new Set(),names=new Map();
  const byIndex=models.map(m=>{
    const saved=typeof m.profileId==='string'&&m.profileId.trim()&&Number.isSafeInteger(m.profileVersion)&&m.profileVersion>=0;
    const key=saved?'id:'+m.profileId:'name:'+m.provider;
    if(!groups.has(key)){
      const name=clean(m.provider),number=(names.get(name)||0)+1;
      names.set(name,number);
      groups.set(key,{name,number,count:0,profile:saved?{id:m.profileId,version:m.profileVersion}:null});
    }
    if(m.category)categories.add(m.category);
    const group=groups.get(key);
    group.count++;
    return group;
  });
  const providers=[...groups.values()];
  for(const group of providers){
    const tag=group.profile?'#'+clean(group.profile.id).slice(-6):'未保存';
    group.tag=names.get(group.name)>1?tag:'';
    group.label=group.tag?group.number+' '+group.name:group.name;
  }
  return {models,providers,byIndex,checked:new Set(providers),tabs:['',...categories,'可选'],
    tab:0,side:false,scope:0,currentOnly:false,query:'',efforts:new Map(),
    index:models.findIndex(m=>m.current)};
}

function matches(s){
  const query=s.query.toLowerCase(),category=s.tabs[s.tab];
  const list=[];
  s.models.forEach((m,i)=>{
    if(s.currentOnly?!m.current:!s.checked.has(s.byIndex[i]))return;
    if(category==='可选'?!m.available:category&&category!==m.category)return;
    if(query&&![m.id,m.name,m.provider,m.profileId,m.category,m.description].some(v=>v?.toLowerCase().includes(query)))return;
    list.push(i);
  });
  if(s.quick){
    const rank=m=>m.recent>=0?m.recent:Infinity;
    list.sort((a,b)=>{
      const x=s.models[a],y=s.models[b];
      return Number(y.available)-Number(x.available)||rank(x)-rank(y)||Number(y.current)-Number(x.current);
    });
    if(!query&&list.some(i=>s.models[i].available))return list.filter(i=>s.models[i].available);
  }
  return list;
}

function tabs({tabs,tab},width,paint){
  const label=i=>clean(tabs[i]||'全部');
  const active=fit(label(tab),width-2);
  let text=paint('1;7',`[${active}]`);
  for(let i=tab-1;i>=0&&cells(text)+cells(label(i))+3<=width;i--)text=label(i)+' › '+text;
  for(let i=tab+1;i<tabs.length&&cells(text)+cells(label(i))+3<=width;i++)text+=' › '+label(i);
  return text;
}

function context(n){
  if(!n)return '';
  if(n%1000000===0)return n/1000000+'M';
  if(n%1000===0)return n/1000+'k';
  return String(n);
}

// 预览和交互共用同一帧，返回值不含终端切屏或光标控制序列。
export function renderModelPanel({models,followsManager,notice,columns=100,rows=24,paint=plain},s=initial(models)){
  const w=Math.max(1,columns-1);
  if(w<22||rows<7)return fit('Esc 关闭 · 请放大终端',w);
  const split=w>=64,left=split?Math.min(34,Math.floor(w*0.31)):w-2;
  const right=split?w-left-3:w-2;
  const accent=t=>paint('1;36',t),line=t=>paint('36',t);
  const list=matches(s),pos=Math.max(0,list.indexOf(s.index));
  const index=list[pos],m=models[index];
  const status=followsManager?'跟随全局':'会话模型';
  const heading=`模型 ${list.length?pos+1:0}/${list.length} · ${status}`;
  const title=(t,n)=>{
    const name=fit(` ${t} `,n);
    return accent(name)+line('─'.repeat(n-cells(name)));
  };
  const top=line('╭')+(split?title('供应商',left)+line('┬')+title(heading,right):title(s.side?'供应商':heading,right))+line('╮');
  const bottom=line('╰'+'─'.repeat(left)+(split?'┴'+'─'.repeat(right):'')+'╯');
  if(s.removing){
    const {name,profile,count,tag}=s.removing;
    const prompt=['删除连接 · '+name,'ID '+clean(profile.id),tag,'移除连接及 '+count+' 个模型','依赖此连接的会话可能受影响','仅 y 确认，其他键取消'];
    return prompt.map((t,i)=>paint(i===0?'1;31':'1',fit(t,w))).join('\n');
  }
  const keys=s.side?['↑↓ 移动','Space 勾选','Tab 模型']:['↑↓ 选择','←→ 分类','Tab 筛选','Enter 确认'];
  keys.push('Esc 关闭','Ctrl+A 添加供应商','Ctrl+R 刷新','Ctrl+D 删除','Ctrl+B 预设','Ctrl+G 全局','Ctrl+N 手动','Ctrl+E 强度','Ctrl+U 清搜索');
  const hints=[];
  for(const key of keys){
    if(!hints.length||cells(hints.at(-1)+'  '+key)>w)hints.push(key);
    else hints[hints.length-1]+='  '+key;
  }
  const message=s.hint||notice;
  if(hints.length>Math.max(1,Math.floor(rows/3)))hints.splice(0,hints.length,'Tab 切栏  Esc 关闭',...(rows>=10?['Ctrl+A 添加 Ctrl+R 刷新','Ctrl+D 删除']:[]));
  if(message){
    hints.splice(rows-6);
    hints.unshift(clean(message));
  }
  const height=rows-hints.length-2,details=height>=8?2:height>=5?1:0;
  const visible=height-2-details,offset=start(pos,list.length,visible);
  const scopes=[{label:'全部模型',count:models.length},{label:'当前模型',count:models.filter(x=>x.current).length},...s.providers];
  const first=start(s.scope,scopes.length+1,height);
  function sidebar(row){
    const at=first+row;
    const focus=s.side&&at===s.scope;
    if(at===2)return paint(focus?'1;7':'1;36',pad(fit('  + 添加供应商  Ctrl+A',left),left));
    const i=at>2?at-1:at;
    if(!scopes[i])return '';
    const {label:name,count}=scopes[i];
    const on=i===0?!s.currentOnly&&s.checked.size===s.providers.length:i===1?s.currentOnly:!s.currentOnly&&s.checked.has(scopes[i]);
    const mark=(focus?'› ':'  ')+(i<2?(on?'● ':'  '):on?'[x] ':'[ ] ');
    const room=left-cells(mark)-String(count).length-2;
    const tag=scopes[i].tag;
    const suffix=tag&&room>=cells(tag)+6?' '+tag+' ':' ';
    const text=pad(mark+fit(name,room-cells(suffix)),left-String(count).length-1-cells(suffix))+suffix+count+' ';
    return focus?paint('1;7',text):on?accent(text):text;
  }
  const body=[' '+tabs(s,right-2,paint),accent(' / ')+fit(s.query||'输入即搜索',right-5)+(s.side?'':'▏')];
  for(let j=0;j<visible;j++){
    const item=models[list[offset+j]];
    if(!item){body.push(!j?' '+fit(models.length?'无匹配模型':'暂无模型',right-1):'');continue;}
    const selected=offset+j===pos;
    const marker=(selected?'› ':'  ')+(item.current?'●':' ')+(item.available?' ':'×');
    const ctx=context(item.contextWindow);
    const tail=ctx&&right>=32?ctx+' ctx ':'';
    const width=right-cells(tail)-6;
    const provider=s.byIndex[list[offset+j]].label;
    const size=Math.min(22,Math.floor(width/3));
    const name=(width>=22?pad(fit(provider,size),size)+'  ':'')+clean(item.id);
    const text=pad(marker+' '+fit(name,width),right-cells(tail)-1)+tail;
    const bar=list.length>visible&&j===Math.round(pos*(visible-1)/(list.length-1))?'█':' ';
    body.push((selected&&!s.side?paint('1;7',text):!item.available?paint('33',text):item.current?accent(text):text)+line(bar));
  }
  const effort=m&&(s.efforts.get(index)??m.effort);
  const info=m?[m.current&&'当前',m.efforts?.length&&`强度 [${effort||'默认'}]`,right<40&&s.byIndex[index].label,m.name,m.category,m.contextWindow&&`${context(m.contextWindow)} ctx`].filter(Boolean).join(' · '):'';
  const reason=m&&!m.available?`不可用${m.reason?' · '+m.reason:''}`:'';
  if(details)body.push(accent(' '+fit(details===1&&reason?reason:info,right-1)));
  if(details===2)body.push(paint(reason?'33':'0',' '+fit(reason||m?.description||'',right-1)));
  const edge=line('│');
  const content=body.map((text,i)=>edge+(split?pad(sidebar(i),left)+edge+pad(text,right):pad(s.side?sidebar(i):text,right))+edge);
  return [top,...content,bottom,...hints.map(t=>accent(fit(t,w)))].join('\n');
}

export function renderQuickModel({models,columns=100,rows=24,paint=plain,notice,followsManager},s={...initial(models),quick:true}){
  const w=Math.min(96,Math.max(1,columns-1));
  if(w<22||rows<7)return fit('Esc 取消 · 请放大终端',w);
  const list=matches(s),pos=Math.max(0,list.indexOf(s.index));
  const index=list[pos],m=models[index];
  const height=Math.min(8,rows-5),offset=start(pos,list.length,height);
  const lines=[];
  const line=(text,color='0')=>lines.push(paint(color,fit(text,w)));
  const count=`${m?pos+1:0}/${list.length}`;
  line(w<40&&m?`${count} ${m.id}`:`选择模型 ${count} · ${followsManager?'跟随全局':'本会话'}`,'1;36');
  line('/ '+(s.query||'搜索模型或供应商')+'▏');
  for(const i of list.slice(offset,offset+height)){
    const item=models[i],group=s.byIndex[i];
    const label=!item.available?'不可用':item.current?'当前':item.suggested?'预设':item.recent>=0?'最近':'可选';
    const prefix=(i===index?'› ':'  ')+(item.current?'● ':'  ')+label+' ';
    const room=w-cells(prefix)-2,size=Math.floor(room*0.38);
    const provider=fit(group.label,size);
    line(prefix+pad(fit(item.id,room-size),room-size)+'  '+provider,i===index?'1;7':item.available?'0':'33');
  }
  if(!m)line('无匹配模型 · Ctrl+N 手动输入','33');
  const effort=m&&(s.efforts.get(index)??m.effort);
  const group=s.byIndex[index];
  const details=m&&[m.suggested&&'内置预设，未联网验证',w>=40&&m.current&&'当前',m.contextWindow&&context(m.contextWindow)+(w>=40?' ctx':''),
    m.efforts?.length&&(w>=40?'强度 ':'^E ')+(effort||'默认'),group.tag,group.name].filter(Boolean).join(' · ');
  line(s.hint||notice||(m&&!m.available?m.reason||'此模型不可用':details)||'Ctrl+P 管理供应商','36');
  line(w<40?'Enter 确认  Esc 取消':'↑↓ 选择  Enter 确认  Esc 取消'+(m?.efforts?.length&&w>=43?'  Ctrl+E 强度':''));
  line(w<30?'^P管理 ^G全局 ^N手动':w<46?'Ctrl+P 管理  ^G 全局  ^N 手动':'Ctrl+P 管理供应商  Ctrl+G 恢复全局  Ctrl+N 手动');
  return lines.join('\n');
}

export async function pickModel({input,out,paint,models,followsManager,initialIndex,notice,quick=false}){
  const s=initial(models);
  s.quick=quick;
  if(models[initialIndex])s.index=initialIndex;
  let list=matches(s);
  if(!list.includes(s.index))s.index=list[0];
  function draw(){
    const render=s.quick?renderQuickModel:renderModelPanel;
    const frame=render({models,paint,followsManager,notice,columns:out.columns,rows:out.rows},s);
    out.write('\x1b[H'+frame.replaceAll('\n','\x1b[K\r\n')+'\x1b[J');
  }
  let finish;
  const result=new Promise(resolve=>{finish=resolve;});
  const cancel=()=>finish(null);
  function key(text,k){
    if(!k)return;
    const {name,ctrl}=k,m=models[s.index],delta=name==='up'||name==='left'?-1:1;
    if(s.removing){
      if(text==='y'&&!ctrl&&!k.meta&&!k.shift&&!(out.columns<23||out.rows<7))return finish({remove:s.removing.profile});
      s.removing=null;return draw();
    }
    if(name==='escape'||(ctrl&&name==='c'))return cancel();
    if(out.columns<23||out.rows<7)return;
    s.hint='';notice='';
    if(s.quick&&(ctrl?['p','d','r'].includes(name):['tab','left','right'].includes(name))){
      s.quick=false;
      if(ctrl&&name==='p')s.query='';
      list=matches(s);
      if(!list.includes(s.index))s.index=list[0];
      if(ctrl&&name==='p')return draw();
    }
    if(ctrl&&(name==='d'||name==='r')){
      const group=s.side?s.providers[s.scope-3]:s.byIndex[s.index];
      if(!group?.profile)s.hint='请选择已保存的供应商连接';
      else if(name==='r')return finish({refresh:group.profile});
      else s.removing=group;
      return draw();
    }
    if(ctrl){
      if(name==='b')return finish({togglePresets:true});
      if(name==='g')return finish({global:true});
      if(name==='n')return finish({manual:true});
      if(name==='a')return finish({addProvider:true});
      if(name==='u')s.query='';
      else if(name==='e'&&m?.available&&m.efforts?.length){
        const options=['',...m.efforts];
        const i=options.indexOf(s.efforts.get(s.index)??m.effort);
        s.efforts.set(s.index,options[(i+1)%options.length]);
      }else return;
    }else if(name==='tab')s.side=!s.side;
    else if(name==='pageup'||name==='pagedown'){
      const step=(name==='pageup'?-1:1)*Math.max(1,out.rows-8);
      if(s.side)s.scope=Math.max(0,Math.min(s.providers.length+2,s.scope+step));
      else if(list.length)s.index=list[Math.max(0,Math.min(list.length-1,list.indexOf(s.index)+step))];
    }else if(name==='up'||name==='down'){
      if(s.side)s.scope=Math.max(0,Math.min(s.providers.length+2,s.scope+delta));
      else if(list.length)s.index=list[(list.indexOf(s.index)+delta+list.length)%list.length];
    }else if(name==='left'||name==='right'){
      if(s.side)s.side=false;
      else s.tab=(s.tab+delta+s.tabs.length)%s.tabs.length;
    }else if(s.side&&['space','enter','return'].includes(name)){
      if(s.scope===2)return finish({addProvider:true});
      s.currentOnly=s.scope===1;
      if(s.scope<2){
        s.checked=new Set(s.currentOnly?[]:s.providers);
        s.tab=0;s.query='';
      }
      else{
        const p=s.providers[s.scope-3];
        if(!s.checked.delete(p))s.checked.add(p);
      }
      if(name!=='space')s.side=false;
    }else if(name==='return'||name==='enter'){
      if(m?.available)return finish({index:s.index,effort:s.efforts.get(s.index)??m.effort});
      s.hint=m?.reason||(m?'此模型不可用，请检查供应商':'无匹配模型 · Ctrl+N 手动输入');
    }else if(name==='backspace')s.query=Array.from(s.query).slice(0,-1).join('');
    else if(text&&!k.meta&&!/\p{Cc}/u.test(text)){
      s.side=false;
      s.query+=text;
    }else return;
    list=matches(s);
    if(!list.includes(s.index))s.index=list[0];
    draw();
  }
  try{
    out.write('\x1b[?1049h\x1b[?25l');
    emitKeypressEvents(input);
    input.on('keypress',key);input.once('end',cancel);out.on('resize',draw);
    input.resume();draw();
    return await result;
  }finally{
    input.off('keypress',key);input.off('end',cancel);out.off('resize',draw);
    input.pause();out.write('\x1b[0m\x1b[?25h\x1b[?1049l');
  }
}
