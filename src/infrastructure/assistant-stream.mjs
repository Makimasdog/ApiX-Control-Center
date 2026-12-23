// 每次订阅从当前快照开始。只发送可撤销的预览和进度，正式消息始终由会话事件提供。
export function sendAssistantStream(res,source,version){
  let previous,seq=0,timer,heartbeat,unsubscribe,waiting=false,closed=false;
  function close(){
    if(closed)return;
    closed=true;
    clearTimeout(timer);clearInterval(heartbeat);
    unsubscribe?.();res.off('drain',drain);res.off('close',close);res.off('error',close);
  }
  function end(){close();if(!res.destroyed)res.end();}
  function write(event,data){
    const ok=res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if(!ok){waiting=true;res.once('drain',drain);}
  }
  function drain(){waiting=false;flush();}
  function schedule(){
    if(!closed&&!waiting&&!timer)timer=setTimeout(flush,24);
  }
  function flush(){
    clearTimeout(timer);timer=undefined;
    if(closed||waiting)return;
    try{
      const state=source.read();
      if(!state||state.version!==version||state.status!=='running'){
        write('done',{version});end();return;
      }
      const {step,phase,tool,cursor,text,note='',summary=''}=state;
      const base={version,step,phase,tool,cursor,note,summary};
      if(!previous)write('snapshot',{...base,text});
      else if(step!==previous.step||!text.startsWith(previous.text))write('reset',{...base,text});
      else if(text!==previous.text)write('delta',{...base,offset:previous.text.length,text:text.slice(previous.text.length)});
      else if(phase!==previous.phase||cursor!==previous.cursor||tool!==previous.tool||note!==previous.note||summary!==previous.summary)write('progress',base);
      previous=state;
    }catch{end();}
  }
  if(res.destroyed)return;
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});
  res.on('close',close);res.on('error',close);
  unsubscribe=source.subscribe(schedule);
  // 即使模型暂时不吐字，也要撤销因权限变化失效的预览，并发现来自其他入口的状态变化。
  let lastPing=Date.now();
  heartbeat=setInterval(()=>{
    if(waiting||closed)return;
    flush();
    if(!closed&&!waiting&&Date.now()-lastPing>=10000){
      lastPing=Date.now();
      if(!res.write(': keep-alive\n\n')){waiting=true;res.once('drain',drain);}
    }
  },750);
  heartbeat.unref();
  flush();
}
