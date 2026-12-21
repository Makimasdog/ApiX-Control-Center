import {createInterface,emitKeypressEvents,cursorTo,moveCursor,clearScreenDown} from 'node:readline';
import {HELP} from './commands.mjs';
import {GIT_SUBCOMMANDS} from './git-panel.mjs';
import {cells,fit,label,layout,safe} from './layout.mjs';
import {openEditor} from './editor.mjs';
import {editorScreen,patchRow,progressText,streamView} from './stream-view.mjs';

const commands=HELP.map(([syntax,description])=>{
  const name=syntax.split(' ')[0];
  return name==='/git'?{name,description,subcommands:GIT_SUBCOMMANDS}:{name,description};
});
const frames='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
export function createView(input=process.stdin,out=process.stdout){
  const tty=Boolean(input.isTTY&&out.isTTY);
  const initialRaw=input.isRaw;
  if(tty)input.setRawMode(true);
  const color=tty&&!('NO_COLOR' in process.env)&&process.env.TERM!=='dumb';
  const paint=(code,s)=>color?`\x1b[${code}m${s}\x1b[0m`:s;
  const width=()=>Math.max(8,Math.min(120,(out.columns||80)-2));
  const state={},history=[];
  const {welcome,footer,message}=layout({state,paint,width,out});
  let started=false,reader,lines,interrupt,active,progress,answer='',screen,status,info,lastStatus,stopping=false;
  const drafts=new Map();
  const stream=streamView({out,paint,width,refresh});
  function refresh(force=false){
    if(!tty)return;
    const moved=stream.draw(stream.layout(Boolean(active)),active,screen,force);
    if(!status||active&&!screen)return;
    const next=status();
    if(next!==lastStatus||moved&&!active){
      if(active){if(out.rows!==1)out.write(patchRow(screen.bottom,next));}
      else out.write('\r\x1b[2K'+next+'\r');
      lastStatus=next;
    }
  }
  function print(text){
    if(!tty){if(text)out.write(text);return;}
    active?.erase();
    stream.draw([],null,null,false);
    if(status&&!active)out.write('\r\x1b[2K');
    if(text)out.write(text);
    stream.draw(stream.layout(Boolean(active)),null,null,false);
    active?.draw();
    if(status&&!active){lastStatus=undefined;refresh();}
  }
  function preview(text){if(tty&&!stopping)stream.preview(text);}
  function streamStatus(value){
    if(!tty||stopping)return;
    const changed=info?.phase!==value?.phase;
    info=value;
    if(status){if(changed||!value)refresh();else stream.schedule();}
  }
  function end(){
    info=null;stream.reset();
    if(answer)print(tty?message('assistant',answer):safe(answer)+'\n');
    else refresh();
    answer='';
  }
  function header(data){
    const changed=state.project!==data.project||state.session!==data.session;
    if(changed&&started){answer='';setInterrupt(null);}
    Object.assign(state,data);
    if(!tty)return;
    if(!changed&&started){if(active&&!status)print('');return;}
    end();
    if(!started){print(welcome());started=true;return;}
    print('\n '+paint('36',fit('◆ '+state.project+'  /  #'+state.session.slice(0,8),width()))+'\n');
  }
  function line(role,text){
    if(role==='assistant'){answer='';info=null;stream.reset();}
    else if(answer)end();
    print(tty?message(role,text):safe(text)+'\n');
  }
  function delta(text){answer+=text??'';if(tty&&!stopping)stream.preview(answer,true);}
  function signal(){interrupt?.();}
  function onKey(chunk){if(chunk.includes('\x03')||String(chunk)==='\x1b')signal();}
  const editorOptions=()=>({input,out,history,commands,footer,paint,width,fit,cells,projectPath:state.projectPath||state.path,
    onClear:()=>{stream.reset();out.write('\r\n'.repeat(out.rows||24)+'\x1b[H');}});
  function setInterrupt(fn,phase,enqueue,queued=0){
    if(interrupt)process.off('SIGINT',signal);
    if(progress){
      clearInterval(progress);progress=undefined;
      if(active){
        const draft=active.getText();
        if(draft)drafts.set(state.session,draft);
        active.close();active=undefined;
      }else{input.off('data',onKey);input.pause();}
      screen=status=lastStatus=undefined;
      out.write('\r\x1b[2K');
    }
    if(!fn||interrupt){info=null;stream.reset();if(tty)stream.draw([],active,screen,false);}
    stopping=false;interrupt=fn;
    if(!fn)return;
    process.on('SIGINT',signal);
    if(!tty||active)return;
    const start=Date.now();
    const stop=()=>{
      if(stopping)return;
      stopping=true;queued=0;answer='';info=null;stream.reset();refresh();fn();
    };
    interrupt=stop;
    status=()=>{
      const elapsed=Date.now()-start;
      const frame=process.env.APIX_REDUCED_MOTION==='1'?'●':frames[Math.floor(elapsed/250)%frames.length];
      const stage=stopping?'正在停止':stream.live?'正在回复':phase||label(state.status)||'执行中';
      const hint=enqueue?(queued?'已排队 '+queued:'Enter 排队'):'';
      const w=Math.max(1,Math.min(width(),(out.columns||80)-1));
      return paint('1;36',fit(frame+' '+progressText(info,stage,elapsed,hint,w-2),w));
    };
    function edit(){
      screen=editorScreen(out);
      const editor=openEditor({...editorOptions(),out:screen.terminal,commands:[],initialText:drafts.get(state.session)||'',busy:true,
        footer:()=>lastStatus=status(),onInterrupt:stop});
      drafts.delete(state.session);active=editor;editor.draw();
      editor.result.then(value=>{
        if(active!==editor||interrupt!==stop)return;
        active=screen=undefined;
        const text=value?.trim();
        if(text==='/stop')stop();
        else if(text&&!stopping)queued=enqueue(text);
        else if(text)line('info','正在停止，未发送。按 ↑ 可取回');
        if(value===null){stop();return;}
        if(interrupt===stop)edit();
      });
    }
    if(enqueue){stream.draw(stream.layout(true));edit();}
    else{input.on('data',onKey);input.resume();refresh();}
    progress=setInterval(()=>refresh(),1000);
  }
  async function ask(prompt){
    setInterrupt(null);
    end();
    if(!tty){
      if(!reader){reader=createInterface({input,terminal:false,crlfDelay:Infinity});lines=reader[Symbol.asyncIterator]();}
      const next=await lines.next();return next.done?null:next.value;
    }
    out.write('\n');
    active=openEditor({...editorOptions(),commands:prompt?[]:commands,prompt:safe(prompt),initialText:prompt?'':drafts.get(state.session)||''});
    if(!prompt)drafts.delete(state.session);
    active.draw();
    try{return await active.result;}finally{active=undefined;}
  }
  async function choose(title,items){
    setInterrupt(null);end();if(!items.length)return -1;
    if(!tty){
      line('info',title);items.forEach((item,i)=>line('info',`${i+1}. ${item.label}`));
      const index=Number(await ask())-1;
      return Number.isInteger(index)&&index>=0&&index<items.length?index:-1;
    }
    out.write(`\n ${paint('1;36',fit(title,width()))}\n`);
    return new Promise(resolve=>{
      let index=0,drawn=0;
      function erase(){if(drawn){cursorTo(out,0);moveCursor(out,0,-drawn);clearScreenDown(out);drawn=0;}}
      function draw(){
        erase();
        const count=Math.min(items.length,8,Math.max(1,out.rows-5));
        const start=Math.min(Math.max(0,index-Math.floor(count/2)),items.length-count);
        const rows=[];
        for(let i=start;i<start+count;i++){
          const {label,description}=items[i];
          const name=fit(label,description?Math.floor(width()/2):width()-4);
          const hint=description?paint('90','  '+fit(description,width()-cells(name)-6)):'';
          rows.push((i===index?paint('1;36',' ❯ '+name):'   '+name)+hint);
        }
        rows.push(' '+paint('90',fit(`${index+1}/${items.length}   ↑↓ 选择   Enter 确认   Esc 返回`,width())));
        out.write(rows.join('\n')+'\n');drawn=rows.length;
      }
      function finish(value){
        input.off('keypress',key);input.off('end',cancel);out.off('resize',draw);
        input.pause();erase();resolve(value);
      }
      function cancel(){finish(-1);}
      function key(_,k){
        if(!k)return;
        if(k.name==='escape'||(k.ctrl&&['c','d'].includes(k.name)))return cancel();
        if(k.name==='return'||k.name==='enter')return finish(index);
        if(k.name==='up'||k.name==='down'){index=(index+(k.name==='up'?-1:1)+items.length)%items.length;draw();}
      }
      emitKeypressEvents(input);input.on('keypress',key);input.once('end',cancel);out.on('resize',draw);input.resume();draw();
    });
  }
  function close(){setInterrupt(null);active?.close();reader?.close();if(tty)input.setRawMode(Boolean(initialRaw));end();}
  async function pickModel(props){
    const {models}=props;
    if(tty){
      const panel=await import('./model-panel.mjs');
      return panel.pickModel({...props,input,out,paint});
    }
    const options=models.flatMap((m,index)=>m.available?[{label:`${m.provider} / ${m.id}`,index}]:[]);
    const result=await choose('本会话模型',[{label:'沿用应用全局配置'},...options,{label:'输入其他模型 ID'}]);
    if(result<0)return null;
    if(result===0)return {global:true};
    if(result>options.length)return {manual:true};
    const {index}=options[result-1];
    return {index,effort:models[index].effort};
  }
  async function addProvider(presets,save){
    const form=await import('./provider-form.mjs');
    return form.addProvider({input,out,paint,presets,save});
  }
  return {interactive:tty,terminal:tty?{input,out,paint}:null,header,line,delta,preview,streamStatus,end,ask,choose,pickModel,addProvider,close,setInterrupt};
}
