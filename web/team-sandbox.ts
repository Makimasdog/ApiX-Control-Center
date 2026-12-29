import {simulate} from './team-sandbox-executor.js';
const phase=document.querySelector('#phase')!,log=document.querySelector('#log')!,queue=document.querySelector('#queue')!,resume=document.querySelector<HTMLButtonElement>('#resume')!;
function clear(){phase.textContent='draft';log.replaceChildren();queue.textContent='队列为空';resume.hidden=true;resume.onclick=null;}
window.addEventListener('pagehide',clear);
for(const button of document.querySelectorAll<HTMLButtonElement>('[data-scene]'))button.onclick=()=>{
 clear();const result=simulate(button.dataset.scene!);
 const render=()=>log.replaceChildren(...result.events.map(text=>{const item=document.createElement('li');item.textContent=text;return item;}));
 phase.textContent=result.phase;queue.textContent=result.queue;render();
 if(result.resume){resume.hidden=false;resume.onclick=()=>{phase.textContent=result.resume!();resume.hidden=true;render();};}
};
