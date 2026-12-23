export type AnswerDelta=(delta:string,apiKeyEnv?:string)=>void;

// model-backend counts the wire text, assistant-loop checks message before trimming.
const wireLimit=100000,messageLimit=10000;
const escapes:Record<string,string>={'"':'"','\\':'\\','/':'/',b:'\b',f:'\f',n:'\n',r:'\r',t:'\t'};
const sensitive=/sk-|bearer\b|api[_ -]?key|password|secret|token\s*[:=：]|私钥|密钥|密码|令牌|-----BEGIN|\b1[3-9]\d{9}\b/i;
const hidden=/<\s*\/?\s*(?:[|｜]|(?:think(?:ing)?|analysis|reason(?:ing)?|tool|function|invoke|assistant|system|final)(?:\b|_))|DSML|reasoning_content|tool_calls/i;
const protocol=/(?:["'](?:action|outcome|message|tool|args|arguments|reasoning|thinking|analysis|choices|delta|role|content)["']|\b(?:reasoning|thinking|analysis|tool_call|function_call))\s*[:：]|(?:^|\n)\s*data:\s*(?:\{|\[)/i;
const unsafe=(tail:string)=>sensitive.test(tail)||hidden.test(tail)||protocol.test(tail);

// KMP keeps the longest possible credential prefix off screen, even for overlapping matches.
function credential(secret:string){
  const fallback=new Uint16Array(Math.min(secret.length,messageLimit));
  for(let i=1,j=0;i<fallback.length;i++){
    while(j&&secret[i]!==secret[j])j=fallback[j-1]!;
    if(secret[i]===secret[j])j++;
    fallback[i]=j;
  }
  let matched=0;
  return (c:string)=>{
    while(matched&&secret[matched]!==c)matched=fallback[matched-1]!;
    if(secret[matched]===c)matched++;
    return matched===secret.length?-1:matched;
  };
}

function stream(){
  type Phase='start'|'key'|'name'|'colon'|'value'|'string'|'separator'|'end'|'failed';
  let phase:Phase='start',wire=0,field='',token='',escape='',high='';
  let action=false,outcome=false,message='',visible=0,preview:string|undefined;
  let keyEnv='',tail='',domain=false,nonblank=false,dirty=false;
  const failed=()=>phase==='failed';
  const credentials:Array<ReturnType<typeof credential>>=[];
  function fail(){phase='failed';preview=undefined;message=tail='';credentials.length=0;}

  // Streaming equivalents of sensitiveMemory. Only the email domain and credentials
  // can span an unbounded run after whitespace folding, so track those separately.
  function append(c:string){
    if(message.length===messageLimit||/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(c))return fail();
    if(high){
      if(!/[\uDC00-\uDFFF]/.test(c))return fail();
      high='';
    }else if(/[\uD800-\uDBFF]/.test(c))high=c;
    else if(/[\uDC00-\uDFFF]/.test(c))return fail();
    let held=high.length;
    for(const advance of credentials){
      const n=advance(c);
      if(n<0)return fail();
      held=Math.max(held,n);
    }
    if(domain&&/[\w.-]\.[a-z]$/i.test(tail)&&/[a-z]/i.test(c))return fail();
    if(!/[\w.-]/.test(c))domain=c==='@'&&/[\w.+-]$/.test(tail);
    if(!/\s/.test(c))tail+=c;
    else if(!/[ \n]$/.test(tail))tail+=c==='\n'?'\n':' ';
    else if(c==='\n'&&tail.endsWith(' '))tail=tail.slice(0,-1)+'\n';
    // Keep more overlap than the longest folded marker, even without intervening reads.
    if(tail.length>=128){
      if(unsafe(tail))return fail();
      tail=tail.slice(-64);
    }
    message+=c;
    if(!nonblank&&/\S/.test(c))nonblank=true;
    visible=message.length-held;
    dirty=true;
  }

  function decoded(c:string){
    if(phase==='string'&&field==='message')return append(c);
    token+=c;
    if(phase==='name'){
      if(!['action','outcome','message'].some(name=>name.startsWith(token)))fail();
    }else if(!(field==='action'?'finish':'completed').startsWith(token))fail();
  }
  function stringChar(c:string){
    if(escape==='\\'){
      if(c==='u'){escape='u';return;}
      escape='';
      const value=escapes[c];
      return value===undefined?fail():decoded(value);
    }
    if(escape){
      if(!/[\da-f]/i.test(c))return fail();
      escape+=c;
      if(escape.length===5){const value=String.fromCharCode(parseInt(escape.slice(1),16));escape='';decoded(value);}
      return;
    }
    if(c==='\\'){escape=c;return;}
    if(c<' ')return fail();
    if(c!=='"')return decoded(c);
    if(phase==='name'){
      if(!(token==='action'&&!action||token==='outcome'&&!outcome||token==='message'&&!message))return fail();
      field=token;phase='colon';
    }else{
      if(field==='action'&&token==='finish')action=true;
      else if(field==='outcome'&&token==='completed')outcome=true;
      else if(field!=='message'||high||!nonblank)return fail();
      phase='separator';
    }
    token='';
  }
  function consume(c:string){
    if(phase==='name'||phase==='string')return stringChar(c);
    if(/[ \r\n\t]/.test(c))return;
    switch(phase){
      case 'start':if(c==='{'){phase='key';return;}break;
      case 'key':if(c==='"'){phase='name';return;}break;
      case 'colon':if(c===':'){phase='value';return;}break;
      case 'value':if(c==='"'){phase='string';return;}break;
      case 'separator':
        if(action&&outcome&&message){if(c==='}'){phase='end';return;}}
        else if(c===','){phase='key';return;}
    }
    fail();
  }
  const onDelta:AnswerDelta=(delta,env)=>{
    if(phase==='failed')return;
    if((wire+=delta.length)>wireLimit)return fail();
    if(!keyEnv&&env){
      keyEnv=env;dirty=true;
      const secret=process.env[env];
      if(secret){
        const advance=credential(secret);
        credentials.push(advance);
        for(let i=0;i<message.length;i++){
          const held=advance(message[i]!);
          if(held<0)return fail();
          if(i===message.length-1)visible=Math.min(visible,message.length-held);
        }
      }
    }else if(env&&env!==keyEnv)return fail();
    if(wire===delta.length&&delta.length){
      for(const [name,value] of Object.entries(process.env)){
        if(name!==keyEnv&&value&&value.length>=6&&/KEY|TOKEN|SECRET|PASSWORD/i.test(name))credentials.push(credential(value));
      }
    }
    for(let i=0;i<delta.length;i++){
      consume(delta[i]!);
      if(failed())return;
    }
  };
  function read(){
    if(failed()||!action||!outcome||!nonblank)return;
    if(!dirty)return preview;
    if(unsafe(tail)){fail();return;}
    if(visible&&visible<message.length&&/[\uD800-\uDBFF]/.test(message[visible-1]!))visible--;
    preview=visible?message.slice(0,visible):undefined;
    dirty=false;
    return preview;
  }
  return {onDelta,read};
}

export function createLiveAnswer(){
  let current=stream();
  const onDelta:AnswerDelta=(delta,env)=>current.onDelta(delta,env);
  return {onDelta,read:()=>current.read(),reset:()=>{current=stream();}};
}

// 工具步骤的公开说明没有 outcome 字段，且 tool/args 常排在 message 前；
// 这里只做词法级顶层 message 提取，不执行动作、不输出参数或嵌套字段。
function publicNote(limit:number){
  const stack:{type:'object'|'array';expectKey:boolean}[]=[];
  let inString=false,escape='',keyText='',lastKey='',capturePending=false,capturing=false;
  let message='',visible=0,preview:string|undefined,tail='',high='',domain=false,nonblank=false,dirty=false,failed=false,ended=false,keyEnv='',wire=0;
  const credentials:Array<ReturnType<typeof credential>>=[];
  function fail(){failed=true;preview=undefined;message=tail='';credentials.length=0;}
  function append(c:string){
    if(message.length===limit)return;
    if(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(c))return fail();
    if(high){
      if(!/[\uDC00-\uDFFF]/.test(c))return fail();
      high='';
    }else if(/[\uD800-\uDBFF]/.test(c))high=c;
    else if(/[\uDC00-\uDFFF]/.test(c))return fail();
    let held=high.length;
    for(const advance of credentials){
      const n=advance(c);
      if(n<0)return fail();
      held=Math.max(held,n);
    }
    if(domain&&/[\w.-]\.[a-z]$/i.test(tail)&&/[a-z]/i.test(c))return fail();
    if(!/[\w.-]/.test(c))domain=c==='@'&&/[\w.+-]$/.test(tail);
    if(!/\s/.test(c))tail+=c;
    else if(!/[ \n]$/.test(tail))tail+=c==='\n'?'\n':' ';
    if(tail.length>=128){if(unsafe(tail))return fail();tail=tail.slice(-64);}
    message+=c;
    if(!nonblank&&/\S/.test(c))nonblank=true;
    visible=message.length-held;
    dirty=true;
  }
  function decoded(c:string){
    if(capturing)append(c);
    else if(keyText.length<=32)keyText+=c;
  }
  function stringChar(c:string){
    if(escape==='\\'){
      if(c==='u'){escape='u';return;}
      escape='';const value=escapes[c];return value===undefined?fail():decoded(value);
    }
    if(escape){
      if(!/[\da-f]/i.test(c))return fail();
      escape+=c;
      if(escape.length===5){const value=String.fromCharCode(parseInt(escape.slice(1),16));escape='';decoded(value);}
      return;
    }
    if(c==='\\'){escape=c;return;}
    if(c<' ')return fail();
    if(c!=='"')return decoded(c);
    inString=false;
    if(capturing){capturing=false;return;}
    const top=stack[stack.length-1];
    if(stack.length===1&&top?.type==='object'&&top.expectKey){lastKey=keyText;keyText='';top.expectKey=false;}
    else keyText='';
  }
  function consume(c:string){
    if(failed||ended)return;
    if(inString)return stringChar(c);
    if(/[ \r\n\t]/.test(c))return;
    if(c==='"'){
      inString=true;escape='';keyText='';
      const top=stack[stack.length-1];
      if(capturePending&&stack.length===1&&top?.type==='object'){capturing=true;capturePending=false;}
      return;
    }
    if(c==='{'){stack.push({type:'object',expectKey:true});capturePending=false;return;}
    if(c==='['){stack.push({type:'array',expectKey:false});capturePending=false;return;}
    if(c==='}'||c===']'){
      if(!stack.length)return fail();
      stack.pop();capturePending=false;keyText='';
      if(!stack.length)ended=true;
      return;
    }
    if(c===':'){
      if(stack.length===1&&stack[0]!.type==='object'&&lastKey==='message'&&!stack[0]!.expectKey)capturePending=true;
      return;
    }
    if(c===','){
      if(stack.length===1&&stack[0]!.type==='object'){stack[0]!.expectKey=true;lastKey='';}
      capturePending=false;
      return;
    }
    capturePending=false;
  }
  const onDelta:AnswerDelta=(delta,env)=>{
    if(failed||ended)return;
    if((wire+=delta.length)>100000)return fail();
    if(!keyEnv&&env){
      keyEnv=env;
      const secret=process.env[env];
      if(secret){
        const advance=credential(secret);credentials.push(advance);
        for(let i=0;i<message.length;i++){const n=advance(message[i]!);if(n<0)return fail();}
      }
    }else if(env&&env!==keyEnv)return fail();
    for(let i=0;i<delta.length;i++){consume(delta[i]!);if(failed||ended)return;}
  };
  return {
    onDelta,
    read(){
      if(failed||!nonblank)return;
      if(!dirty)return preview;
      if(unsafe(tail)){fail();return;}
      let end=Math.min(visible,message.length,limit);
      while(end&&/[\uD800-\uDBFF]/.test(message[end-1]!))end--;
      preview=end?message.slice(0,end):undefined;
      dirty=false;
      return preview;
    },
  };
}

export function createPublicNote(limit=2000){
  let current=publicNote(limit);
  const onDelta:AnswerDelta=(delta,env)=>current.onDelta(delta,env);
  return {onDelta,read:()=>current.read(),reset:()=>{current=publicNote(limit);}};
}
