import {safe} from './layout.mjs';

// 一次提问输出一组独立 JSON 行。预览可撤销，只有 result 是最终结论。
export function jsonStream(out=process.stdout){
  let sessionId,seq=0,preview='',result='',failure='',interrupt,phaseKey,closed=false;
  function emit(type,data={}){
    if(!closed)out.write(JSON.stringify({type,seq:++seq,sessionId,...data})+'\n');
  }
  function header(state){
    if(sessionId)return;
    sessionId=state.session;
    emit('start',{project:state.project});
  }
  function streamStatus(value){
    if(!value){phaseKey=undefined;return;}
    const {phase,step,tool,firstMs}=value;
    const next=JSON.stringify([phase,step,tool,firstMs]);
    if(next===phaseKey)return;
    phaseKey=next;emit('progress',{phase,step,tool,firstMs});
  }
  function update(value){
    const text=safe(value);
    if(text===preview)return;
    if(text.startsWith(preview))emit('delta',{offset:preview.length,text:text.slice(preview.length)});
    else emit('reset',{text});
    preview=text;
  }
  function line(role,value){
    const text=safe(value);
    if(role==='assistant'){result=text;preview='';}
    if(role==='tool')emit('tool',{text});
    if(role==='error'){failure=text;emit('error',{text});}
  }
  function setInterrupt(fn){
    if(interrupt)process.off('SIGINT',interrupt);
    interrupt=fn;
    if(fn)process.on('SIGINT',fn);
  }
  function close(code){
    setInterrupt(null);
    if(preview)update('');
    emit('result',{ok:code===0,text:result,...(code?{error:failure||'本轮未完成'}:{})});
    closed=true;
  }
  return {interactive:false,streaming:true,header,line,preview:update,streamStatus,setInterrupt,close,
    ask:async()=>null,choose:async()=>-1};
}
