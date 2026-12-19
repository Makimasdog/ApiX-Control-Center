// 这是 ApiX 自己的下游协议，服务端只发送经过筛选的正文和阶段，不转发供应商原始帧。
const phases=new Set(['preparing','generating','checking','tool','retrying']);
const MAX_FRAME=128*1024;

export async function* turnFrames(body,version,signal,onActivity){
  let buffer='',text='',seq=0,step=0;
  const decoder=new TextDecoder('utf-8',{fatal:true});
  for await(const chunk of body){
    if(signal?.aborted)return;
    onActivity?.();
    buffer+=decoder.decode(chunk,{stream:true});
    for(;;){
      const boundary=/\r?\n\r?\n/.exec(buffer);
      if((boundary?.index??buffer.length)>MAX_FRAME)throw Error('会话流帧过大');
      if(!boundary)break;
      const block=buffer.slice(0,boundary.index);
      buffer=buffer.slice(boundary.index+boundary[0].length);
      if(!block||block.startsWith(':'))continue;
      let id,type;
      const lines=[];
      for(const row of block.split(/\r?\n/)){
        if(row.startsWith('event:'))type=row.slice(6).trim();
        if(row.startsWith('id:'))id=Number(row.slice(3));
        if(row.startsWith('data:'))lines.push(row.slice(5).trimStart());
      }
      if(!Number.isSafeInteger(id)||id!==seq+1)throw Error('会话流序号不连续');
      const frame=JSON.parse(lines.join('\n'));
      if(frame.version!==version)throw Error('会话轮次已变化');
      if(type==='done')return;
      if(!phases.has(frame.phase)||!Number.isSafeInteger(frame.step)||frame.step<step||!Number.isSafeInteger(frame.cursor)||frame.cursor<0)
        throw Error('无效的会话流状态');
      if((!seq&&type!=='snapshot')||(seq&&type==='snapshot')||(seq&&step!==frame.step&&type!=='reset'))throw Error('会话流需要重新同步');
      if(type!=='progress'&&typeof frame.text!=='string')throw Error('会话流正文不完整');
      if(type==='snapshot'||type==='reset')text=frame.text;
      else if(type==='delta'){
        if(frame.offset!==text.length)throw Error('会话流文字位置不连续');
        text+=frame.text;
      }else if(type!=='progress')throw Error('未知会话流事件');
      if(text.length>10000)throw Error('会话流正文过长');
      seq=id;step=frame.step;
      if(signal?.aborted)return;
      const tool=typeof frame.tool==='string'&&/^[\w.-]{1,80}$/.test(frame.tool)?frame.tool:undefined;
      yield {type,version,step,phase:frame.phase,tool,cursor:frame.cursor,text};
    }
  }
  if(!signal?.aborted)throw Error('会话流意外断开');
}

// 仅重连只读订阅。每次重连以完整的当前快照为准，不重发用户消息，也不重放工具。
export async function followTurn({client,id,projectId,version,signal,onFrame,onReconnect}){
  for(let retry=0;retry<=2;retry++){
    if(signal.aborted)return;
    try{
      await client.streamTurn(id,{projectId,version,signal,onFrame});
      return;
    }catch(error){
      if(signal.aborted)return;
      if(retry===2||error.status&&error.status<500)throw error;
      onReconnect();
      await new Promise(resolve=>{
        const timer=setTimeout(finish,125*(retry+1));
        function finish(){clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();}
        signal.addEventListener('abort',finish,{once:true});
      });
    }
  }
}
