// The caller caps raw bytes before decoding. Only a blank line dispatches an event.
export function sseDecoder(dispatch:(name:string,payload:string)=>boolean){
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let line='',afterCR=false,name='',data='';
  function accept(value:string){
    if(!value){
      const stop=data!==''&&dispatch(name,data.slice(1));
      name='';data='';return stop;
    }
    const colon=value.indexOf(':');
    const field=colon<0?value:value.slice(0,colon);
    const text=colon<0?'':value.slice(colon+(value[colon+1]===' '?2:1));
    if(field==='data')data+='\n'+text;
    if(field==='event')name=text;
    return false;
  }
  return (bytes:Uint8Array)=>{
    const chunk=decoder.decode(bytes,{stream:true});
    let start=0;
    for(let i=0;i<chunk.length;i++){
      const ch=chunk[i];
      // CR is already a line ending. Swallow only its immediately following LF.
      if(afterCR){afterCR=false;if(ch==='\n'){start=i+1;continue;}}
      if(ch!=='\r'&&ch!=='\n')continue;
      afterCR=ch==='\r';
      if(accept(line+chunk.slice(start,i)))return;
      line='';start=i+1;
    }
    line+=chunk.slice(start);
  };
}
