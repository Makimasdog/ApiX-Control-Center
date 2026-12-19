import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createRequire} from 'node:module';
import {setTimeout as delay,setImmediate as tick} from 'node:timers/promises';
import {createView} from '../src/tui/view.mjs';
import {cells} from '../src/tui/layout.mjs';
import {transcript} from '../src/tui/transcript.mjs';

const {Terminal}=createRequire(import.meta.url)('@xterm/xterm');
function fixture(t,tty=true){
  const input=new PassThrough(),out=new PassThrough();
  input.isTTY=out.isTTY=tty;input.setRawMode=()=>{};
  out.rows=18;out.columns=88;
  const term=new Terminal({rows:out.rows,cols:out.columns,convertEol:true});
  const ui=createView(input,out);
  t.after(()=>{ui.close();term.dispose();});
  async function screen(){
    await new Promise(resolve=>term.write(out.read()?.toString()??'',resolve));
    const b=term.buffer.active;
    return Array.from({length:b.length},(_,i)=>b.getLine(i).translateToString(true)).join('\n');
  }
  return {ui,input,out,term,screen};
}

test('首帧即时，密集更新只写变化行，结束撤销挂起帧并保留草稿',async t=>{
  const {ui,input,out,screen}=fixture(t);
  ui.setInterrupt(()=>{},'',()=>1);
  input.write('草稿');await tick();
  ui.preview('固定行\n初始');assert.match(await screen(),/初始/);
  for(let i=1;i<=50;i++)ui.preview(`固定行\n第${i}次`);
  assert.equal(out.read(),null);await delay(60);
  const patch=out.read().toString();assert.match(patch,/第50次/);assert.doesNotMatch(patch,/草稿|固定行|第49次|─/);
  out.unshift(Buffer.from(patch));assert.match(await screen(),/固定行\n 第50次[\s\S]*草稿/);
  ui.preview('未验收');ui.line('assistant','正式答案');
  const ask=ui.ask();input.write('继续\r');assert.equal(await ask,'草稿继续');
  await delay(60);const all=await screen();
  assert.doesNotMatch(all,/固定行|第50次|未验收/);assert.equal(all.split('正式答案').length,2);
  assert.equal(input.listenerCount('data'),0);assert.equal(out.listenerCount('resize'),0);
});

test('长代码块跟随末行，缩放和撤销后回滚区无预览',async t=>{
  const {ui,term,screen,out}=fixture(t);
  ui.line('assistant','旧消息\n'.repeat(25)+'历史末行');
  ui.setInterrupt(()=>{},'',()=>1);
  const body='```js\n'+'临时内容 **原样**\n'.repeat(200)+'最后一行';
  ui.preview(body);assert.match(await screen(),/│ 临时内容 \*\*原样\*\*\n │ 最后一行/);
  term.resize(44,18);out.columns=44;out.emit('resize');
  assert.match(await screen(),/│ 最后一行/);
  ui.preview(body+'挂起');ui.preview('');await delay(60);
  const all=await screen();
  assert.doesNotMatch(all,/临时内容|最后一行|挂起/);
  assert.match(all,/历史末行/);
});

test('增量 Markdown 与完整排版一致，宽字、表格和围栏跨帧稳定',()=>{
  const opts={cells,width:()=>22,paint:(_,s)=>s},render=transcript(opts);
  let text='';
  for(const part of ['# 标题\n','~~~js\n','中文👩‍💻'.repeat(40),'\n**代码**','\n~~~\n','a|b\n','--|--','\nx|y','\n尾行']){
    text+=part;
    const rows=render(text,6);
    assert.deepEqual(rows,transcript(opts)(text).split('\n').slice(-6));
    assert.ok(rows.every(row=>cells(row)<=22));
  }
});

test('阶段、首字耗时和字数仅显示允许字段，Esc 停止后无迟到帧',async t=>{
  const {ui,input,screen,out}=fixture(t);let stopped=0;
  ui.setInterrupt(()=>stopped++,'',()=>1,2);
  for(const [phase,name] of Object.entries({preparing:'准备',generating:'回复',checking:'检查',reconnecting:'连接',retrying:'重试',tool:'read_file'})){
    ui.streamStatus({phase,tool:'read_file',step:2,chars:17,firstMs:345,reasoning:'秘密'});
    const text=await screen();assert.ok(text.includes(name));assert.match(text,/17字.*345ms.*Esc 停止.*已排队 2/);
    assert.doesNotMatch(text,/秘密|token/);
  }
  ui.streamStatus(null);assert.doesNotMatch(await screen(),/read_file|345ms/);
  ui.preview('撤销');ui.preview('迟到');input.write('\x03');await tick();
  assert.equal(stopped,1);ui.preview('忽略');await delay(60);
  assert.doesNotMatch(await screen(),/迟到|撤销|忽略/);
  ui.setInterrupt(null);assert.equal(out.listenerCount('resize'),0);
});

test('无排队编辑器时直接进入 ask，移除忙态监听器',async t=>{
  const {ui,input,out}=fixture(t);const before=process.listenerCount('SIGINT');
  ui.setInterrupt(()=>{});ui.preview('短');ui.preview('挂起');
  const ask=ui.ask();assert.equal(input.listenerCount('data'),1);
  input.write('回答\r');assert.equal(await ask,'回答');
  assert.equal(process.listenerCount('SIGINT'),before);
  assert.equal(input.listenerCount('data'),0);assert.equal(out.listenerCount('resize'),0);
});

test('切换会话撤销旧帧，原会话草稿可恢复',async t=>{
  const {ui,input,screen,out}=fixture(t);
  const header=session=>ui.header({session,project:'项目'});
  header('first');ui.setInterrupt(()=>{},'',()=>1);
  input.write('原草稿');await tick();ui.preview('旧预览');ui.preview('旧挂起帧');
  header('second');await delay(60);
  assert.doesNotMatch(await screen(),/旧预览|旧挂起帧|原草稿/);
  assert.equal(input.listenerCount('data'),0);assert.equal(out.listenerCount('resize'),0);
  header('first');const answer=ui.ask();input.write('\r');assert.equal(await answer,'原草稿');
});

test('单次命令保留停止提示，拒绝未脱敏字段和迟到帧',async t=>{
  const {ui,input,screen}=fixture(t);let stops=0;
  ui.setInterrupt(()=>stops++);
  ui.streamStatus({phase:'tool',tool:'{"action":"秘密"}',step:'协议'});
  ui.preview('短');ui.preview('追加');await delay(60);
  const text=await screen();assert.match(text,/追加[\s\S]*Esc 停止/);
  assert.doesNotMatch(text,/秘密|协议|action/);
  ui.preview('迟到');input.write('\x1b');await delay(60);
  assert.equal(stops,1);assert.doesNotMatch(await screen(),/追加|迟到/);
});

test('管道输出只写正式答案',t=>{
  const {ui,out}=fixture(t,false);
  ui.setInterrupt(()=>{});ui.preview('不输出');ui.streamStatus({phase:'tool',tool:'read_file'});
  ui.line('assistant','确定');ui.end();assert.equal(out.read().toString(),'确定\n');
});
