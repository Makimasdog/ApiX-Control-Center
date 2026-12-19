import { changeBus } from './change-bus.mjs';
import { sendAssistantStream } from './assistant-stream.mjs';
import { snapshot, messageEventsSince, discussCoordinationSession, assistantTurnStream } from '../../control-plane.mjs';
import { get, post, requiredProject, messageLimit } from './route-definition.mjs';

export const eventsRoutes = [
  get(/^\/api\/assistant\/sessions\/([^/]+)\/stream$/,({m,query,res})=>{
    const version=Number(query.get('version'));
    if(!Number.isSafeInteger(version)||version<1)throw Error('请提供有效的会话版本');
    sendAssistantStream(res,assistantTurnStream(m[1],requiredProject(query)),version);
  },{raw:true}),
  // ===== 总览与事件流 =====
  // raw:true 表示处理器自行写响应头和数据流（SSE/ETag），http-handler.mjs 不再自动序列化
  //
  // 全局快照：支持 ETag 条件请求，未修改时返回 304 节省带宽
  get(/^\/api\/snapshot$/,({req,res})=>{const value=snapshot(req.headers['if-none-match']);if(value.notModified){res.writeHead(304,{'ETag':value.etag,'Cache-Control':'no-cache'});res.end();}else{res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-cache','ETag':value.etag});res.end(JSON.stringify(value.data));}},{raw:true}),
  //
  // SSE 事件流：按项目订阅增量变更，替代固定轮询
  // 机制：changeBus 订阅 + 30s 兜底轮询 + 15s 心跳保活
  // 支持 Last-Event-ID 断点续传（从 req.headers 或 query 参数获取）
  get(/^\/api\/events\/stream$/,({req,res,query})=>{const projectId=requiredProject(query),agentId=query.get('agentId');let lastId=Number(req.headers['last-event-id']??query.get('after')??0)||0;const write=events=>{for(const event of events){res.write(`id: ${event.id}\nevent: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`);lastId=event.id;}};let stopped=false,debounce=null;const stop=()=>{stopped=true;clearTimeout(debounce);clearInterval(fallback);clearInterval(heartbeat);unsubscribe();};const poll=()=>{if(stopped)return;try{write(messageEventsSince(projectId,agentId,lastId));}catch(error){if(!res.destroyed)res.write(`event: error\ndata: ${JSON.stringify({error:error.message})}\n\n`);stop();}};const schedule=()=>{if(stopped||debounce)return;debounce=setTimeout(()=>{debounce=null;poll();},50);};res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-store',Connection:'keep-alive','X-Accel-Buffering':'no'});const unsubscribe=changeBus.subscribe(change=>{if(!change.projectId||change.projectId===projectId)schedule();});const fallback=setInterval(poll,30000);const heartbeat=setInterval(()=>{if(!res.destroyed)res.write(`event: heartbeat\ndata: ${JSON.stringify({at:new Date().toISOString()})}\n\n`);},15000);req.on('close',stop);poll();},{raw:true}),
  //
  // 协调会话流式消息：SSE 推送 AI 推理的增量文本（delta）、工具调用（tool）和完成事件
  post(/^\/api\/coordination\/sessions\/([^/]+)\/messages\/stream$/,async({res,m,body})=>{const emit=(type,value)=>{if(!res.destroyed)res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);};res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-store',Connection:'keep-alive','X-Accel-Buffering':'no'});emit('start',{sessionId:m[1]});try{const result=await discussCoordinationSession(m[1],body,delta=>emit('delta',{text:delta}),tool=>emit('tool',tool));emit('complete',result);}catch(error){emit('error',{error:error.message});}res.end();},messageLimit,{raw:true}),
];
