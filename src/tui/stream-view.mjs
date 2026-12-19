import {cells,fit,safe} from './layout.mjs';
import {transcript} from './transcript.mjs';

const stages=new Map(Object.entries({preparing:'准备中',generating:'正在回复',tool:'调用工具',checking:'检查中',reconnecting:'重新连接',retrying:'正在重试'}));
const count=n=>Number.isSafeInteger(n)&&n>=0;
export function progressText(info,fallback,elapsed,hint,width){
  const {phase,tool,step,chars,firstMs}=info??{};
  const stage=stages.get(phase)||fallback;
  const details=[];
  if(phase==='tool'&&typeof tool==='string'&&/^[\p{L}\p{N}_.:-]{1,64}$/u.test(tool))details.push(tool);
  if(count(step))details.push(`第${step}步`);
  if(count(chars))details.push(`${chars}字`);
  if(count(firstMs))details.push(`首字 ${firstMs}ms`);
  details.push(`${Math.floor(elapsed/1000)}s`);
  const keys='Esc 停止'+(hint?' · '+hint:'');
  let text=stage;
  for(const item of details)if(cells(text+' '+item+' · '+keys)<=width)text+=' '+item;
  return fit(text+' · '+keys,width);
}

// openEditor 将整块输入区一次写入，再向上移动到编辑光标。记录这两个距离，
// 让预览和底栏可以绕过草稿，用相对位移更新单行。
export function editorScreen(out){
  let lines=[''],up=0;
  const terminal={
    get rows(){return out.rows;},get columns(){return out.columns;},
    on:(...args)=>out.on(...args),off:(...args)=>out.off(...args),
    write(text,callback){
      if(text.includes('\r\n')){lines=text.split('\r\n');up=0;}
      else if(/^\x1b\[\d+A$/.test(text))up=Number(text.slice(2,-1));
      return out.write(text,callback);
    },
  };
  return {terminal,get lines(){return lines;},get top(){return lines.length-1-up;},get bottom(){return up;}};
}

export function patchRow(offset,text){
  const move=offset?`\x1b[${Math.abs(offset)}${offset<0?'A':'B'}`:'';
  return `\x1b7${move}\r\x1b[2K${text}\x1b8`;
}

export function streamView({out,paint,width,refresh}){
  let text='',rows=[],timer,render,previous;
  function cancel(){clearTimeout(timer);timer=undefined;}
  function reset(){cancel();text='';render=previous=undefined;out.off('resize',resize);}
  function resize(){render=undefined;refresh(true);}
  function schedule(){
    timer??=setTimeout(()=>{timer=undefined;refresh();},32);
  }
  function preview(value,immediate=false){
    if(!value){reset();if(rows.length)refresh();return;}
    if(value===text)return;
    const first=!text;
    if(first)out.prependListener('resize',resize);
    text=value;
    if(first||immediate)refresh();else schedule();
  }
  function layout(busy){
    cancel();
    const height=out.rows||24;
    const limit=height-(busy?Math.max(5,Math.floor(height/2)):1);
    if(!text||limit<1||out.columns<10)return [];
    if(render&&previous?.text===text&&previous.limit===limit)return previous.rows;
    render??=transcript({paint,cells,width});
    previous={text,limit,rows:render(safe(text).trimEnd(),limit)};
    return previous.rows;
  }
  function draw(next,editor,screen,force){
    const moved=force||next.length!==rows.length;
    if(moved)editor?.erase();
    const top=moved?0:screen?.top??0;
    let patch=moved&&!editor?'\r\x1b[2K':'';
    if(force||next.length<rows.length){
      // 缩列时终端可能已经把旧分隔线和正文折成多行，在编辑器重排前计入。
      let back=rows.length;
      if(force&&out.columns){
        for(const row of [...rows,...(screen?.lines??[])]){
          back+=Math.max(0,Math.ceil(cells(row)/out.columns)-1);
        }
      }
      patch='\r'+(back?`\x1b[${back}A`:'')+'\x1b[J';rows=[];
    }
    next.forEach((row,i)=>{
      if(i>=rows.length)patch+=row+'\r\n';
      else if(row!==rows[i])patch+=patchRow(i-rows.length-top,row);
    });
    if(patch)out.write(patch);
    rows=next;
    if(moved)editor?.draw();
    return moved;
  }
  return {preview,reset,schedule,layout,draw,get live(){return Boolean(text);}};
}
