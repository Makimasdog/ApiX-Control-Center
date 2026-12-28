const source=document.querySelector('#source')!;
const historyList=document.querySelector('#history')!;
const next=document.querySelector<HTMLButtonElement>('#next')!;
if(window.location.hash==='#quick-start'){
  const exit=document.querySelector<HTMLAnchorElement>('header a')!;
  exit.href='/#quick-start';
  exit.textContent='退出试用，返回快速开始';
}
let stage=0;
function record(message:string){
  const line=document.createElement('li');
  line.textContent=message;
  historyList.append(line);
}
function render(){
  source.textContent=`export function subtotal(price, count) {\n  return price ${stage>=2?'*':'+'} count\n}`;
  next.textContent=['请助手排查','同意修改样例','验收修改','已验收'][stage]!;
  next.disabled=stage===3;
}
function reset(){
  stage=0;
  historyList.replaceChildren();
  record('你 · 3 件单价 12 元的商品，小计为什么是 15 元？');
  render();
}
next.addEventListener('click',()=>{
  if(stage===0)record('模拟助手 · 这里把单价和数量相加了。建议把 + 改成 *，只改 src/cart.js。');
  if(stage===1)record('模拟助手 · 已更新样例中的一行代码。可以点击模拟测试查看结果。');
  if(stage===2)record('你 · 已验收样例修改。可以重试或退出。');
  stage++;
  render();
});
document.querySelector('#check')!.addEventListener('click',()=>record(stage>=2?'模拟测试通过 · 小计为 36 元。':'模拟测试失败 · 预期 36 元，实际 15 元。'));
document.querySelector('#reset')!.addEventListener('click',reset);
window.addEventListener('pagehide',reset);
reset();
