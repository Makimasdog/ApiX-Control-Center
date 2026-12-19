import {emitKeypressEvents} from 'node:readline';
import {cells,fit,safe} from './layout.mjs';

const graphemes=new Intl.Segmenter('zh',{granularity:'grapheme'});
function rowsOf(text,width){
  const result=[];
  for(const line of safe(text).replaceAll('\t','    ').split('\n')){
    const color=line.startsWith('@@')?'36':line.startsWith('diff --git')?'1':line.startsWith('+')?'32':line.startsWith('-')?'31':'';
    let part='',used=0;
    for(const {segment} of graphemes.segment(line)){
      const n=cells(segment);
      if(used+n>width&&part){result.push({part,color});part='';used=0;}
      part+=segment;used+=n;
    }
    result.push({part,color});
  }
  return result;
}

// 在备用屏上分页，结束时恢复原对话位置。会话列表内调用时沿用已有备用屏。
export async function readPanel({input,out,paint=(_,s)=>s},{title,text,nested=false}){
  let top=0,rows=[],capacity=1,last=0;
  function draw(){
    top=Math.min(last,Math.max(0,top));
    const w=Math.max(1,out.columns-1);
    const lines=[paint('1;36',fit(' '+title,w))];
    for(const {part,color} of rows.slice(top,top+capacity))lines.push(' '+(color?paint(color,part):part));
    while(lines.length<=capacity)lines.push('');
    lines.push(paint('90',fit(` ${Math.min(rows.length,top+capacity)}/${rows.length}  Esc 返回   ↑↓ 滚动   PgUp/PgDn 翻页   Home/End 首尾`,w)));
    out.write('\x1b[H'+lines.join('\x1b[K\r\n')+'\x1b[K\x1b[J');
  }
  function resize(){
    capacity=Math.max(1,(out.rows||24)-2);
    rows=rowsOf(text,Math.max(2,(out.columns||80)-2));
    last=Math.max(0,rows.length-capacity);draw();
  }
  const {promise,resolve}=Promise.withResolvers();
  function key(_,k){
    if(!k)return;
    if(['escape','return','enter','q'].includes(k.name)||k.ctrl&&k.name==='c')return resolve();
    const step={up:-1,down:1,k:-1,j:1,pageup:-capacity,pagedown:capacity,space:capacity,home:-top,end:last-top}[k.name];
    if(typeof step==='number'){top+=step;draw();}
  }
  try{
    if(!nested)out.write('\x1b[?1049h\x1b[?25l');
    emitKeypressEvents(input);input.on('keypress',key);input.once('end',resolve);out.on('resize',resize);
    input.resume();resize();await promise;
  }finally{
    input.off('keypress',key);input.off('end',resolve);out.off('resize',resize);
    if(!nested){input.pause();out.write('\x1b[0m\x1b[?25h\x1b[?1049l');}
  }
}
