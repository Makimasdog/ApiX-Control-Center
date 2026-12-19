import {emitKeypressEvents} from 'node:readline';
import {cells,fit,safe} from './layout.mjs';

const plain=(_,text)=>text;
const PROTOCOLS=['openai-completions','openai-responses','anthropic-messages'];
const LOOPBACK=['localhost','127.0.0.1','[::1]'];
// [字段, 标签, 空值提示]：顺序即表单顺序，最后一个可聚焦项是保存按钮。
const FIELDS=[['name','名称','必填'],['baseUrl','Base URL','必填'],
  ['apiType','协议',''],['contextWindow','上下文','可留空'],['apiKey','密钥','回环可空']];
const MANUAL=[...FIELDS.slice(0,2),['model','模型 ID','必填'],...FIELDS.slice(2)];
const fields=s=>s.manual?MANUAL:FIELDS;
const pad=(text,width)=>text+' '.repeat(Math.max(0,width-cells(text)));
const catalog=value=>Array.isArray(value)?value:Array.isArray(value?.providers)?value.providers:[];
function providerAddress(value){
  const raw=value.trim();
  const shorthand=/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw);
  if(!shorthand&&!/^https?:\/\//i.test(raw))return null;
  let url;
  try{url=new URL(shorthand?'http://'+raw:raw);}catch{return null;}
  if(url.username||url.password||url.search||url.hash||/[\\\s?#]/u.test(raw))return null;
  const local=LOOPBACK.includes(url.hostname);
  if(shorthand&&!local)return null;
  // 只规范本机的标准版本路径，保留自定义网关路径的大小写。
  if(local&&/^\/v1\/?$/i.test(url.pathname))url.pathname='/v1';
  return {local,baseUrl:url.href.replace(/\/$/,'')};
}

export function formState(){
  return {values:{name:'',baseUrl:'',model:'',apiType:PROTOCOLS[0],contextWindow:'',apiKey:''},
    manual:false,focus:0,preset:-1,hint:'',busy:false};
}

// 编辑时光标在末尾，超出宽度时保留尾部，让用户看到正在输入的部分。
function tail(text,width){
  if(cells(text)<=width)return text;
  let out='',total=0;
  for(const ch of Array.from(text).reverse()){
    const size=cells(ch);
    if(total+size>width-1)break;
    out=ch+out;total+=size;
  }
  return '…'+out;
}

function fieldRow(s,index,inner,labelWidth,paint){
  const [key,label,note]=fields(s)[index];
  const focused=s.focus===index,raw=s.values[key];
  const text=(key==='apiKey'?(raw?'•'.repeat(Math.min(Array.from(raw).length,24)):''):raw)||note;
  const width=inner-labelWidth-2;
  const protocol=key==='apiType';
  const caret=protocol?(focused&&width>=24?' ◂ ▸':''):focused&&raw?'▏':'';
  const body=pad(tail(protocol&&width<cells(text)?text.split('-').at(-1):text,width-cells(caret))+caret,width);
  const style=focused?'1;7':raw?'0':'90';
  return paint(style,(focused?'›':' ')+pad(fit(label,labelWidth),labelWidth)+' '+body);
}

function saveRow(s,inner,paint){
  const focused=s.focus===fields(s).length;
  const text=fit((focused?'› ':'  ')+(s.busy?'正在保存…':s.manual?'保存供应商':'获取模型并保存'),inner);
  return pad(focused?paint('1;7',text):paint('1;36',text),inner);
}

// 预览和交互共用同一帧，返回值不含终端切屏或光标控制序列。
export function renderProviderForm({presets,columns=100,rows=24,paint=plain},state){
  const w=Math.min(76,Math.max(1,columns-1));
  if(w<22||rows<7)return fit('Esc 取消 · 请放大终端',w);
  const s=state??formState(),all=catalog(presets);
  const accent=t=>paint('1;36',t),line=t=>paint('36',t);
  const action=s.manual?'自动':'手动';
  const hints=['Ctrl+P 预设 Ctrl+N '+action, 'Tab/↑↓ 切换  ←→ 协议  Enter 下一项/保存  Esc 取消'];
  if(w<cells(hints[1]))hints.splice(1,1,'Tab 切换  ←→ 协议','Enter 继续  Esc 取消');
  if(rows<10)hints.splice(0,hints.length,'Ctrl+N '+action+'  Esc 取消');
  const inner=w-2,height=rows-2-hints.length-(s.hint?1:0);
  const body=fields(s).map((_,i)=>fieldRow(s,i,inner,8,paint));
  body.push(saveRow(s,inner,paint));
  if(height>body.length)body.unshift(accent(' '+fit('预设 '+(all[s.preset]?.name??'自定义'),inner-1)));
  const start=Math.max(0,Math.min(s.focus-1,body.length-height));
  body.splice(0,start);body.splice(height);
  if(s.hint)body.push(paint('31',' '+fit(s.hint,inner-1)));
  const edge=line('│');
  const title=()=>{const name=fit(s.manual?' 添加供应商 · 手动 ':' 添加供应商 · 自动 ',inner);return accent(name)+line('─'.repeat(Math.max(0,inner-cells(name))));};
  return [line('╭')+title()+line('╮'),
    ...body.map(text=>edge+pad(text,inner)+edge),
    line('╰'+'─'.repeat(inner)+'╯'),
    ...hints.map(t=>accent(fit(t,w)))].join('\n');
}

// 不把可能包含请求体的异常文本写回终端。
function failure(error){
  if(error?.code==='DUPLICATE_PROVIDER')return '供应商已存在，请改名或刷新原连接';
  if(error?.code==='DISCOVERY_FAILED')return '自动获取失败，请检查地址、密钥或使用手动模式（Ctrl+N）';
  if(error?.status===401||error?.status===403)return '保存失败，请检查本机访问权限';
  if(error?.status===400)return '保存失败，请检查地址、协议及凭据';
  return '保存失败，请检查本机 ApiX 服务及填写内容后重试';
}

export async function addProvider({input,out,paint=plain,presets,save}){
  const all=catalog(presets),s=formState();
  let finish,done=false;
  const result=new Promise(resolve=>{finish=resolve;});
  const end=value=>{if(done)return;done=true;finish(value);};
  const cancel=()=>end(null);
  function draw(){
    const frame=renderProviderForm({presets:all,columns:out.columns,rows:out.rows,paint},s);
    out.write('\x1b[H'+frame.replaceAll('\n','\x1b[K\r\n')+'\x1b[J');
  }
  // 换地址就作废旧密钥，避免把上一家的密钥发往新地址。
  function setBase(url){
    if(s.values.baseUrl===url)return;
    s.values.baseUrl=url;s.values.apiKey='';
  }
  function move(delta){
    const count=fields(s).length+1;
    s.focus=(s.focus+delta+count)%count;s.hint='';draw();
  }
  function fill(index){
    s.preset=index;
    const preset=all[index];
    if(preset){
      setBase(safe(preset.baseUrl??''));
      const model=preset.models?.[0];
      s.values.name=safe(preset.name??'');
      s.values.model=safe(model?.id??'');
      s.values.apiType=PROTOCOLS.includes(preset.apiType)?preset.apiType:PROTOCOLS[0];
      s.values.contextWindow=s.manual&&model?.contextWindow?String(model.contextWindow):'';
    }
    s.hint='';draw();
  }
  async function submit(){
    const {name,model,apiType,contextWindow,apiKey}=s.values;
    const address=providerAddress(s.values.baseUrl);
    const context=contextWindow?Number(contextWindow):null;
    const problem=!name.trim()?'请填写名称':!s.values.baseUrl.trim()?'请填写 Base URL':!address?'Base URL 地址格式无效，请以 http:// 或 https:// 开头':s.manual&&!model.trim()?'请填写模型 ID':
      context!==null&&(!Number.isSafeInteger(context)||context<4096||context>1000000)?'上下文窗口应为 4096–1000000 Token':
      !apiKey.trim()&&!address.local?'请填写 API Key；本机回环服务可留空':'';
    if(problem){s.hint=problem;return draw();}
    s.values.baseUrl=address.baseUrl;
    s.busy=true;s.hint='';draw();
    try{
      const saved=await save({version:0,name:name.trim(),baseUrl:address.baseUrl,...(s.manual?{model:model.trim()}:{}),
        apiType,contextWindow:context,apiKey:apiKey.trim()});
      s.busy=false;end(saved);
    }catch(error){
      s.busy=false;s.hint=failure(error);draw();
    }
  }
  let paste=null;
  function key(text,k){
    if(done||s.busy||!k)return;
    const {name,ctrl,shift}=k,field=fields(s)[s.focus]?.[0];
    if(name==='paste-start'){paste='';return;}
    if(paste!==null){
      if(name!=='paste-end'){paste+=text??'';return;}
      text=paste.trim();paste=null;
      if(/\p{Cc}/u.test(text)){s.hint='请一次只粘贴一行';return draw();}
    }
    if(field==='apiType'&&(name==='backspace'||(ctrl&&name==='u')||(!ctrl&&text&&!/\p{Cc}/u.test(text))))return;
    if(name==='escape'||(ctrl&&['c','d'].includes(name)))return cancel();
    if(ctrl){
      if(name==='n'){
        s.manual=!s.manual;
        if(s.focus>=2)s.focus=s.manual?2:Math.max(2,s.focus-1);
        s.hint='';return draw();
      }
      if(name==='p'){
        if(!all.length){s.hint='没有可用的供应商预设';return draw();}
        return fill(s.preset+1>=all.length?-1:s.preset+1);
      }
      if(name==='u'&&field){
        if(field==='baseUrl')setBase('');else s.values[field]='';
        s.hint='';return draw();
      }
      return;
    }
    if(name==='tab'||k.sequence==='\x1b[Z')return move(shift?-1:1);
    if(name==='return'||name==='enter')return s.focus===fields(s).length?submit():move(1);
    if(name==='up')return move(-1);
    if(name==='down')return move(1);
    if(name==='left'||name==='right'){
      const delta=name==='left'?-1:1,models=all[s.preset]?.models;
      if(field==='apiType')s.values.apiType=PROTOCOLS[(PROTOCOLS.indexOf(s.values.apiType)+delta+PROTOCOLS.length)%PROTOCOLS.length];
      else if(field==='model'&&models?.length){
        const at=models.findIndex(m=>m.id===s.values.model),next=models[(at+delta+models.length)%models.length];
        s.values.model=safe(next?.id??'');
        if(next?.contextWindow)s.values.contextWindow=String(next.contextWindow);
      }else return;
      s.hint='';return draw();
    }
    if(name==='backspace'){
      if(!field)return;
      const next=Array.from(s.values[field]).slice(0,-1).join('');
      if(field==='baseUrl')setBase(next);else s.values[field]=next;
      s.hint='';return draw();
    }
    if(text&&!k.meta&&!/\p{Cc}/u.test(text)){
      if(!field)return;
      if(field==='contextWindow'&&/\D/.test(text))return;
      const next=s.values[field]+text;
      if(field==='baseUrl')setBase(next);else s.values[field]=next;
      s.hint='';return draw();
    }
  }
  try{
    out.write('\x1b[?1049h\x1b[?25l\x1b[?2004h');
    emitKeypressEvents(input);
    input.on('keypress',key);input.once('end',cancel);out.on('resize',draw);
    input.resume();draw();
    return await result;
  }finally{
    input.off('keypress',key);input.off('end',cancel);out.off('resize',draw);
    s.values.apiKey='';paste=null;
    input.pause();out.write('\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l');
  }
}
