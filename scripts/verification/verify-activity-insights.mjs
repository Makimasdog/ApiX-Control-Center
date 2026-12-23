import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {isAbsolute,join,resolve} from 'node:path';
import {mkdir} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {startDeliveryFixture} from '../../test/delivery-fixture.mjs';

const moduleName=process.env.APIX_PLAYWRIGHT_MODULE??'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
const output=resolve('.tmp-activity-insights-review');
await mkdir(output,{recursive:true});

const h=await startDeliveryFixture({startupMs:45000,name:'Alpha 项目'});
let browser;
try{
  const db=new DatabaseSync(join(h.dir,'data','apix.sqlite'));
  const now=new Date();
  const isoDaysAgo=(days,hour=10)=>{const d=new Date(now.getFullYear(),now.getMonth(),now.getDate()-days,hour,0,0);return d.toISOString();};
  try{
    const {mkdirSync}=await import('node:fs');
    const subB=join(h.project,'beta-repo'),subG=join(h.project,'gamma-repo');
    mkdirSync(subB,{recursive:true});mkdirSync(subG,{recursive:true});
    const beta=(await h.request('/api/projects',{name:'Beta 研发库',path:subB})).id;
    const gamma=(await h.request('/api/projects',{name:'Gamma 实验室',path:subG})).id;
    const sessionA=await h.request('/api/assistant/sessions',{projectId:h.projectId});
    const usage=db.prepare(`INSERT INTO model_token_usage(id,invocation_id,attempt,project_id,session_id,purpose,provider,model,api_type,status,usage_complete,input_tokens,output_tokens,cached_input_tokens,estimated_prompt_tokens,created_at)
      VALUES (?,?,?,?,?,?,?,?,'api',?,?,?,?,?,?,?)`);
    // 近 7 天与近 30 天分布不同模型/供应商，并混入未观测、部分观测与待确认记录。
    for(let day=0;day<28;day++){
      const at=isoDaysAgo(day,9);
      usage.run('api-'+day,'inv-'+day,1,day%3===0?beta:h.projectId,sessionA.id,'p',day%2===0?'openai':'anthropic',day%2===0?'gpt-4.1':'claude-sonnet-4','completed',1,1200+day*37,80+day*3,400,1500,at);
    }
    usage.run('api-pending','inv-p',1,beta,null,'p','openai','gpt-4.1','pending',0,null,null,null,2400,isoDaysAgo(0,11));
    usage.run('api-partial','inv-part',1,h.projectId,sessionA.id,'p','local','local-qwen','failed',0,null,12,null,999,isoDaysAgo(1,15));
    usage.run('api-old','inv-old',1,beta,null,'p','openai','gpt-4.1','completed',1,500,50,20,500,isoDaysAgo(20,8));

    for(const [id,pid,runtime,day] of [['task-alpha',h.projectId,'codex',0],['task-beta',beta,'claude',1],['task-gamma',gamma,'codex',3]]){
      db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run(id,pid,runtime,'任务目标 '+id,'completed',isoDaysAgo(day,12),isoDaysAgo(day,12));
      for(let r=0;r<2;r++){
        const rid=id+'-run-'+r;
        db.prepare('INSERT INTO runs(id,task_id,runtime,status,status_source,started_at) VALUES(?,?,?,?,?,?)')
          .run(rid,id,runtime,r===1?'failed':'completed','test',isoDaysAgo(day,12+r));
        db.prepare('INSERT INTO apix_run_usage VALUES (?,?,?,?,?,?)').run(rid,8000+r*100,200,500,runtime+'-jsonl',isoDaysAgo(day,12+r));
      }
      db.prepare('INSERT INTO approvals(id,task_id,action,status,created_at) VALUES(?,?,?,?,?)')
        .run('appr-'+id,id,'执行测试命令','approved',isoDaysAgo(day,13));
    }
    const cost=db.prepare('INSERT INTO scheduling_reservations VALUES (?,?,NULL,100,?,?,?,?)');
    cost.run('task-alpha-run-0',h.projectId,'USD','settled',125,isoDaysAgo(0,12));
    cost.run('unlinked-1',beta,'USD','settled',40,isoDaysAgo(1,8));

    // 再补足超过默认每页数量的记录以验证翻页。
    for(let i=0;i<52;i++){
      usage.run('extra-'+i,'inv-x-'+i,1,beta,null,'p','openai','gpt-4.1-mini','completed',1,10+i,2,null,20,isoDaysAgo(5,6));
    }

    browser=await chromium.launch({headless:true});
    const page=await browser.newPage({viewport:{width:1366,height:900}});
    page.setDefaultTimeout(15000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await h.authorize(page);
    await page.addInitScript(id=>localStorage.setItem('apix.selectedProject',id),h.projectId);
    await page.goto(h.origin);
    await page.waitForFunction(()=>document.querySelector('#workspace-project')?.options.length>=1);

    const activity=page.locator('#activity-insights');
    async function openActivity(){
      if(await activity.evaluate(el=>el.open))return;
      const isMobile=await page.evaluate(()=>innerWidth<768);
      if(isMobile){
        const navInert=await page.locator('#main-navigation').evaluate(el=>el.inert);
        if(navInert)await page.locator('#navigation-toggle:visible, #assistant-menu:visible').first().click();
      }
      await page.locator('#activity-open').click();
      await activity.waitFor({state:'visible'});
      await page.waitForFunction(()=>document.querySelector('#activity-insights [data-banner]')?.hidden===true&&document.querySelectorAll('#activity-insights .au-event').length>0);
    }
    async function assertNoOverflow(tag){
      const m=await activity.evaluate(el=>{
        const docOk=document.documentElement.scrollWidth<=document.documentElement.clientWidth+1;
        const dialogOk=el.scrollWidth<=el.clientWidth+1;
        const r=el.getBoundingClientRect();
        return {docOk,dialogOk,left:r.left,right:r.right,width:r.width,vw:innerWidth};
      });
      assert.ok(m.docOk&&m.dialogOk&&m.left>=-1&&m.right<=m.vw+1,tag+' 溢出: '+JSON.stringify(m));
    }

    // 1. 默认打开保留当前项目、近 7 天范围与近 30 天切换。
    await openActivity();
    assert.equal(await activity.locator('[data-f="project"]').inputValue(),h.projectId);
    assert.ok((await activity.locator('.au-event').count())>0);
    await activity.locator('[data-range="30"]').click();
    await page.waitForFunction(()=>document.querySelector('#activity-insights [data-total-count]')?.textContent.includes('条')&&!document.querySelector('#activity-insights [data-banner]')?.offsetParent);
    await assertNoOverflow('初始 1366');

    // 2. 切全部项目，验证跨项目汇总与项目名标签。
    await activity.locator('[data-f="project"]').selectOption('all');
    await page.waitForFunction(()=>document.querySelector('#activity-insights .au-project-chip')?.textContent==='Beta 研发库'||[...document.querySelectorAll('#activity-insights .au-project-chip')].some(x=>x.textContent.includes('Beta')));
    const projectNames=await activity.locator('.au-project-chip').allInnerTexts();
    assert.ok(projectNames.some(n=>n.includes('Beta')||n.includes('Gamma')));

    // 3. 分页：上一页/下一页与页码变化。
    const pagerCount=async()=>page.evaluate(()=>document.querySelector('#activity-insights [data-page-info]')?.textContent||'');
    const p1=await pagerCount();
    assert.match(p1,/第 1 \/ \d+ 页/);
    if(await activity.locator('#activity-next').isEnabled()){
      await activity.locator('#activity-next').click();
      await page.waitForFunction(prev=>document.querySelector('#activity-insights [data-page-info]')?.textContent!==prev,p1);
      assert.match(await pagerCount(),/第 2 \/ \d+ 页/);
      await activity.locator('#activity-prev').click();
      await page.waitForFunction(()=>document.querySelector('#activity-insights [data-page-info]')?.textContent.startsWith('第 1'));
    }

    // 4. UUID 默认隐藏完整串（只显示短码按钮，不在正文裸奔）。
    await page.waitForFunction(()=>document.querySelectorAll("#activity-insights .au-id-btn").length>0);
    const bodyText=await activity.locator('[data-timeline]').innerText();
    assert.equal(bodyText.includes('b94d9d72-59da-47a9'),false);
    const fullIdButtons=await activity.locator('.au-id-btn').allInnerTexts();
    assert.ok(fullIdButtons.length>0&&fullIdButtons.every(t=>!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(t)),'时间线不应裸露完整 UUID');

    // 5. 详情抽屉 + 复制编号 + 原始 ID 全文可见可复制。
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    const firstIdBtn=activity.locator('.au-id-btn').first();
    const idTitle=await firstIdBtn.getAttribute('title');
    const fullId=(idTitle||'').replace('复制完整编号：','');
    assert.ok(fullId.length>=20);
    await activity.locator('.au-btn-detail').first().click();
    const drawer=activity.locator('[data-drawer]');
    await drawer.waitFor({state:'visible'});
    assert.ok(!((await drawer.innerText()).includes(fullId)),'详情未展开编号前不应裸露完整 UUID');
    await drawer.getByRole('button',{name:'显示编号'}).click();
    assert.ok((await drawer.innerText()).includes(fullId),'点击显示编号后应可见完整编号');
    await drawer.getByRole('button',{name:'复制编号'}).click();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),fullId);
    await drawer.locator('[aria-label="关闭详情"]').click();

    // 6. 跨项目定位具体任务 ID 与运行 ID（全部项目范围内）。
    await activity.locator('[data-f="project"]').selectOption('all');
    await activity.locator('[data-f="locate"]').fill('task-beta');
    await page.waitForFunction(()=>document.querySelector('#activity-insights [data-focus]')?.textContent.includes('定位任务 task-beta')&&Number.parseInt((document.querySelector('#activity-insights [data-total-count]')?.textContent||'0'))>=4);
    await activity.locator('[data-f="locate"]').fill('task-beta-run-1');
    await page.waitForFunction(()=>document.querySelector('#activity-insights [data-focus]')?.textContent.includes('定位任务 task-beta-run-1')&&(document.querySelector('#activity-insights [data-total-count]')?.textContent||'').startsWith('1 '));
    assert.equal(await activity.locator('.au-event').first().getAttribute('data-kind'),'run');
    await activity.locator('[data-f="locate"]').fill('');
    await activity.locator('[data-f="locate"]').press('Enter');

    // 7. 自定义单价估算：实测与估算分离。
    await activity.locator('.au-cost-panel summary').click();
    await activity.locator('[data-est="input"]').fill('2');
    await activity.locator('[data-est="output"]').fill('8');
    assert.match(await activity.locator('[data-est-out]').innerText(),/估算 \$.* 美元/);
    await activity.locator('.au-cost-panel summary').click();
    await activity.locator('[data-f-reset]').click();

    // 8. 空态可恢复：搜索不存在的关键词 -> 空态按钮 -> 恢复有数据。
    await activity.locator('[data-f="q"]').fill('绝不存在的关键词xyz');
    await page.waitForFunction(()=>document.querySelector('#activity-insights .au-empty')!==null);
    await activity.locator('.au-empty button').click();
    await page.waitForFunction(()=>document.querySelectorAll('#activity-insights .au-event').length>0);

    // 9. 错误态可恢复：拦截一次接口返回 500 -> 出现非空错误说明与重试 -> 恢复 200 后点重试恢复。
    let failOnce=true;
    await page.route('**/api/activity-insights?**',async route=>{
      if(failOnce){failOnce=false;return route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:'模拟后端读取故障'})});}
      return route.continue();
    });
    await activity.locator('#activity-refresh').click();
    await page.waitForFunction(()=>document.querySelector('#activity-insights [data-banner]')?.dataset.kind==='error');
    assert.match(await activity.locator('[data-banner]').innerText(),/模拟后端读取故障/);
    await assertNoOverflow('错误态');
    await page.unroute('**/api/activity-insights?**');
    await activity.locator('[data-banner] [data-retry]').click();
    await page.waitForFunction(()=>document.querySelector('#activity-insights [data-banner]')?.hidden===true&&document.querySelectorAll('#activity-insights .au-event').length>0);

    // 10. 保留既有「接入 · 本机 CLI 与用量」入口联动。
    await activity.locator('#activity-external').click();
    await page.locator('#external-agents[open]').waitFor();
    await page.locator('#external-agents').getByRole('button',{name:'关闭',exact:true}).click();
    await activity.waitFor({state:'visible'});

    await activity.locator('#activity-fullscreen').click();
    assert.equal(await activity.locator('#activity-fullscreen').getAttribute('aria-pressed'),'true');
    await assertNoOverflow('全屏展开');
    await activity.locator('#activity-fullscreen').click();
    // 11. 13 主题 × 1366px / 390px：无溢出、文字与卡片不撞色、截图留证。
    const themes=['light','graphite','midnight','matcha','mocha','sakura','tokyo','oled','monochrome','swiss','native','monodeck','obsidian'];
    await activity.locator('[data-f="project"]').selectOption('all');
    await page.waitForFunction(()=>document.querySelectorAll('#activity-insights .au-event').length>5);
    await activity.locator('[data-range="30"]').click();
    await page.waitForFunction(()=>document.querySelector('#activity-insights [data-banner]')?.hidden===true);

    const samples=[];
    for(const width of [1366,390]){
      await page.setViewportSize({width,height:width===390?844:900});
      await openActivity();
      for(const theme of themes){
        await page.evaluate(t=>{
          const key='apix.workspace.appearance.v1';
          const cur=JSON.parse(localStorage.getItem(key)||'{}');
          cur.theme=t;cur.accentMode='theme';cur.followSystem=false;
          localStorage.setItem(key,JSON.stringify(cur));
        },theme);
        await page.reload();
        await openActivity();
        await page.waitForTimeout(80);
        await assertNoOverflow(width+'px '+theme);
        const contrast=await page.evaluate(()=>{
          const card=document.querySelector('#activity-insights .au-kpi');
          const val=document.querySelector('#activity-insights .au-kpi-value');
          if(!card||!val)return {ok:false,reason:'KPI 缺失'};
          const cs=getComputedStyle(val),bs=getComputedStyle(card);
          return {ok:cs.color!==bs.backgroundColor,color:cs.color,bg:bs.backgroundColor,h:card.getBoundingClientRect().height};
        });
        assert.ok(contrast.ok&&contrast.h>60,width+'px '+theme+' 卡片对比异常 '+JSON.stringify(contrast));
        if(['light','graphite','swiss','midnight','matcha','monochrome','obsidian'].includes(theme)){
          await page.screenshot({path:join(output,'activity-'+width+'-'+theme+'.png'),animations:'disabled'});
        }
      }
      await page.evaluate(()=>localStorage.removeItem('apix.workspace.appearance.v1'));
    }

    // 12. 跨项目回跳真实生效：全部项目下筛选 kind=task 的 Beta 任务并「查看任务」。
    await page.setViewportSize({width:1366,height:900});
    await page.evaluate(()=>{
      localStorage.setItem('apix.workspace.appearance.v1',JSON.stringify({theme:'light',accentMode:'theme',followSystem:false}));
    });
    await page.reload();
    await openActivity();
    await activity.locator('[data-f="project"]').selectOption('all');
    await activity.locator('button[data-kind="task"]').click();
    await page.waitForFunction(()=>document.querySelectorAll('#activity-insights .au-event[data-kind="task"]').length>=2);
    // 定位 task-beta（无 conversation_id 时打开任务详情弹窗）。
    await activity.locator('[data-f="locate"]').fill('task-beta');
    await page.waitForFunction(()=>document.querySelectorAll('#activity-insights .au-event[data-kind="task"]').length===1);
    await activity.locator('.au-btn-trace').first().click();
    await activity.waitFor({state:'hidden'});
    await page.locator('#task-details-dialog[open]').waitFor();
    assert.match(await page.locator('#task-details-content').innerText(),/任务目标 task-beta/);
    await page.locator('#task-details-close').click();

    assert.deepEqual(errors,[],'页面脚本错误: '+errors.join('; '));
    console.log(JSON.stringify({
      passed:true,themesChecked:themes.length,widths:[1366,390],paidModelCalls:0,output,
      checks:['保留原入口','近7/30天切换','跨项目汇总','分页','UUID收敛与复制','详情抽屉','任务/运行ID定位','自定义估算分离','空态恢复','500错误恢复','接入入口联动','13主题实测','跨项目回跳任务详情']
    },null,2));
  }finally{db.close();}
}finally{
  await browser?.close();
  await h.close();
}
