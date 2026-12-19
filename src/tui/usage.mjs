const known=n=>Number.isSafeInteger(n)&&n>=0;
const number=n=>known(n)?n.toLocaleString('en-US'):'—';
const time=ms=>!known(ms)?'—':ms<1000?`${ms} ms`:`${(ms/1000).toFixed(2)} s`;
const percent=ratio=>`${(ratio*100).toFixed(1)}%`;

// 同一次请求的分子分母配对，失败、未结算和缺报不能拼成一条速度。
export function speed(call){
  if(call?.status!=='completed'||!known(call.outputTokens)||!known(call.durationMs)||!call.durationMs)return '—';
  return `${(call.outputTokens*1000/call.durationMs).toFixed(1)} tok/s`;
}
function field(group,key){
  const n=group[key];
  if(!known(n))return '—';
  return number(n)+(group.coverage?.[key]<group.calls?'*':'');
}
function total(group){
  if(!known(group.inputTokens)||!known(group.outputTokens))return '—';
  const sum=group.inputTokens+group.outputTokens;
  if(!known(sum))return '—';
  return number(sum)+(group.incomplete||['inputTokens','outputTokens'].some(k=>group.coverage?.[k]<group.calls)?'*':'');
}
function contextPercent(data){
  return known(data.usedTokens)&&known(data.windowTokens)&&data.windowTokens>0?percent(data.usedTokens/data.windowTokens):'—';
}
export function summary(data){
  const {session,recent}=data.usage;
  const latest=recent[0];
  const rate=speed(latest);
  return {tokens:session.calls?total(session):'0',rate:rate==='—'?'':rate,occupancy:contextPercent(data),
    last:latest?`最近请求 · ${latest.model} · 输入 ${number(latest.inputTokens)} · 输出 ${number(latest.outputTokens)} · ${time(latest.durationMs)} · ${rate}`:''};
}
export async function readUsage(client,id,signal){
  const data=await client.get(`/api/assistant/sessions/${encodeURIComponent(id)}/context`,null,signal);
  if(!data?.usage?.session||!Array.isArray(data.usage.recent))throw Error('当前服务未返回 Token 用量');
  return data;
}
export function usageLines(data){
  const {session,task,project,recent,taskId}=data.usage;
  const lines=['Token 统计    输入 + 输出，缓存和推理分项不重复相加'];
  for(const [title,g] of [['当前会话',session],[taskId?'当前任务':'本会话无任务记录',task],['整个项目',project]]){
    if(!g)continue;
    if(!g.calls){lines.push(`${title}   暂无调用`);continue;}
    lines.push(`${title}   ${total(g)} Token    输入 ${field(g,'inputTokens')}    输出 ${field(g,'outputTokens')}`,
      `  缓存读 ${field(g,'cachedInputTokens')}    缓存写 ${field(g,'cacheWriteTokens')}    推理 ${field(g,'reasoningTokens')}`,
      `  请求 ${g.calls}    失败 ${g.failed}    重试 ${g.retries}    待结算 ${g.pending}    累计耗时 ${time(g.durationMs)}`);
    if(Number.isFinite(g.cacheRead?.ratio))lines.push(`  缓存读取占比 ${percent(g.cacheRead.ratio)}（${g.cacheRead.eligibleCalls}/${g.calls} 次有配对数据）`);
  }
  lines.push(`上下文估算   ${number(data.usedTokens)} / ${number(data.windowTokens)}   ${contextPercent(data)}   剩余 ${number(data.remainingTokens)}`);
  if(recent.length){
    lines.push(`${taskId?'当前任务':'本会话无任务记录'} · 最近 ${Math.min(recent.length,8)} 次请求`);
    for(const call of recent.slice(0,8)){
      const timestamp=new Date(call.createdAt);
      const stamp=Number.isFinite(timestamp.valueOf())?timestamp.toLocaleTimeString('zh-CN',{hour12:false}):'';
      lines.push(`${stamp}  ${call.model}  ${call.status}  ↑${number(call.inputTokens)} ↓${number(call.outputTokens)}  ${time(call.durationMs)}  ${speed(call)}`);
    }
  }
  lines.push('tok/s 按输出 Token ÷ 请求总秒数计算，含首字等待。* 为部分上报，— 为未知。');
  return lines;
}
