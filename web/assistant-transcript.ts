import { assistantTimeline } from './assistant-view.js';
import type { CollaborationSpeech } from './collaboration-scene.js';
import { html } from './html.js';

type Events = Parameters<typeof assistantTimeline>[0];
type Transcript = { id: string; status: string; busy: boolean; events: Events; previousEventId: number | null };

export function mountTranscript(root: HTMLElement) {
  const $ = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const renderedEventIds = new Set<number>();
  let renderedSession = '', lastRender = '';

  function reset() {
    renderedEventIds.clear();
    renderedSession = '';
    lastRender = '';
  }

  function render(s: Transcript, olderEvents: Events, olderCursor: number | null | undefined, collaborationSpeech: CollaborationSpeech[]) {
    const events=[...new Map([...olderEvents,...s.events].map(event=>[event.id,event])).values()].sort((first,second)=>first.id-second.id);
    const cursor=olderCursor===undefined?s.previousEventId:olderCursor;
    // 收口块只在会话已静止时出现，所以静止与否要进入渲染签名，否则停止后不会重绘。
    const settled=!Boolean(s.busy||['running','waiting_agents','waiting_user'].includes(s.status));
    const blocked=['attention','stopped'].includes(s.status);
    const signature=JSON.stringify([s.id,events,collaborationSpeech,cursor,settled,blocked]);
    const box=$('#assistant-transcript'),selection=window.getSelection();
    if(signature===lastRender||selection&&!selection.isCollapsed&&box.contains(selection.anchorNode))return;
    const nearBottom=box.scrollHeight-box.scrollTop-box.clientHeight<100;
    const openRecords=new Set(renderedSession===s.id?[...box.querySelectorAll<HTMLDetailsElement>('details[data-execution-record][open]')].map(node=>node.dataset.executionRecord):[]);
    if(renderedSession!==s.id){renderedSession=s.id;renderedEventIds.clear();}
    box.innerHTML=(cursor?'<button class="text-action" id="assistant-load-older">加载更早记录</button>':'')+assistantTimeline(events,collaborationSpeech,s.id,{settled,blocked});
    for(const node of box.querySelectorAll<HTMLDetailsElement>('details[data-execution-record]'))node.open=openRecords.has(node.dataset.executionRecord);
    // 只给本轮新到达的消息加入场动画；整段 innerHTML 每次刷新都是新节点，因此必须按事件 id 判定。
    for(const node of box.querySelectorAll<HTMLElement>('[data-event-id]')){
      const id=Number(node.dataset.eventId);
      if(!renderedEventIds.has(id))node.classList.add('is-new');
      renderedEventIds.add(id);
    }
    lastRender=signature;
    const msgCount=events.filter(event=>event.kind==='message'||event.role==='user').length;
    const msgBadge=$('#assistant-msg-count');
    msgBadge.hidden=msgCount===0;
    msgBadge.textContent=msgCount?`${msgCount} 条消息`:'';
    const minimap=$('#assistant-minimap');
    const jumps=[...box.querySelectorAll<HTMLElement>('.assistant-message.from-user, .assistant-turn')];
    if(jumps.length>=2){
      minimap.hidden=false;
      minimap.innerHTML=jumps.map((node,idx)=>html`<button type="button" class="minimap-tick ${node.classList.contains('from-user')?'is-user':'is-agent'}" data-minimap-jump="${idx}" aria-label="跳到第 ${idx+1} 条消息" title="第 ${idx+1} 条"></button>`).join('');
    }else{minimap.hidden=true;minimap.replaceChildren();}
    if(nearBottom)box.scrollTop=box.scrollHeight;
    const scrollBtn=root.querySelector<HTMLButtonElement>('#assistant-scroll-bottom');
    if(scrollBtn)scrollBtn.hidden=box.scrollHeight-box.scrollTop-box.clientHeight<=120;
  }

  return { render, reset, invalidate() { lastRender = ''; } };
}
