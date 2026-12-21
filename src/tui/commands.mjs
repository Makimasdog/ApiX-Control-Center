import {manageModels,resolveModelTarget} from './provider-actions.mjs';
import {recentTools} from './activity.mjs';
import {label} from './layout.mjs';
import {showDiff,contextLines} from './workspace-tools.mjs';
import {usageLines} from './usage.mjs';
import {manageGit} from './git-panel.mjs';

export const WORK_MODES=[
  {value:'solo',description:'独立完成：不委派、不使用技能与 MCP 工具'},
  {value:'manager',description:'指挥团队：只读上下文与委派，不直接改文件'},
  {value:'hybrid',description:'协作：自己动手，同时可以委派和调用技能'},
];

export const HELP=[
  ['/help','显示命令说明'],
  ['/new','新建会话（保留当前会话记录）'],
  ['/resume [id]','恢复会话；不带 id 时从本项目会话中选择'],
  ['/model [id]','快速搜索与切换模型、推理强度'],
  ['/providers [add]','管理供应商 · 自动获取、刷新、删除'],
  ['/context','上下文占用与分类明细'],
  ['/diff [--staged] [路径]','按文件浏览 Git 变更'],
  ['/git [子命令]','交互管理 Git 状态、差异、暂存、提交、历史与分支'],
  ['/clear','仅清屏，保留当前会话'],
  ['/agent [名称]','选择本会话使用的助手身份（Bot）'],
  ['/team [模式]','查看已登记团队角色并切换协作模式 solo|manager|hybrid'],
  ['/skills','查看本项目技能并切换启用状态'],
  ['/compact [重点]','压缩历史，保留关键约束与结论'],
  ['/status','显示连接、项目、会话、模型与运行状态'],
  ['/sessions','管理当前项目的会话、归档与回收站'],
  ['/usage','Token 用量、缓存、上下文及请求速度'],
  ['/recover','核对并继续当前中断的会话'],
  ['/stop','停止本轮正在进行的执行'],
  ['/exit','退出终端（可再用 --resume 继续）'],
  ['/keys','查看键盘操作'],
  ['/tools','最近工具和耗时'],
  ['/permissions','查看项目权限范围'],
  ['/queue [clear]','查看或取消本机排队消息'],
];

export function createCommands(context){
  const {client,ui,state,options,version,port,info,problem,reason,choose,refresh,applyDetails,
    busy,createSession,openSession,selectSession}=context;

  async function saveModel(current,target){
    const saved=await client.saveConversationModel(state.sessionId,{version:current.version,...target});
    state.model=saved.settings.model;
    state.providerName=saved.providerName;
    state.effort=saved.settings.reasoningEffort||'';
    state.contextWindow=saved.settings.contextWindow||'';
    context.updateHeader();
    const detail=[state.providerName,state.effort].filter(Boolean).join(' · ');
    info(`${target.useGlobal?'已沿用全局配置：':'本会话模型已切换为 '}${state.model}${detail?`（${detail}）`:''}`);
    return saved;
  }

  async function applyModel(modelId,config){
    const current=config??await client.conversationModel(state.sessionId);
    const wanted=String(modelId??'').trim();
    if(!wanted)return problem('请给出模型 ID');
    const efforts=Array.isArray(current?.efforts)?current.efforts:[];
    const previous=current?.settings?.reasoningEffort??'';
    const effort=wanted===current.settings.model&&efforts.includes(previous)?previous:'';
    const target=await resolveModelTarget(client,current,wanted);
    return saveModel(current,{...target,reasoningEffort:effort});
  }

  async function applyAgent(selector){
    const data=await client.bots();
    const bots=Array.isArray(data?.bots)?data.bots:[];
    const wanted=String(selector??'').trim();
    const found=bots.find(bot=>bot.id===wanted)??bots.find(bot=>bot.name===wanted);
    if(!found)throw new Error(`没有找到助手身份：${wanted}`);
    const details=state.details;
    if(details.busy===true||['running','waiting_agents','waiting_user'].includes(details.status))
      throw new Error('执行中不能切换助手身份，请先等待本轮结束或 /stop');
    applyDetails(await client.switchBot(state.sessionId,{botId:found.id,version:details.version}));
    state.bot=found.name;
    context.updateHeader();
    info(`助手身份已切换为 ${found.name}`);
  }

  async function applyTeam(mode){
    const wanted=String(mode??'').trim();
    const matched=WORK_MODES.find(item=>item.value===wanted);
    if(!matched)throw new Error('协作模式只能是 solo / manager / hybrid');
    const details=state.details;
    applyDetails(await client.setWorkMode(state.sessionId,{workMode:matched.value,version:details.version}));
    state.workMode=matched.value;
    context.updateHeader();
    info(`协作模式已切换为 ${matched.value}：${matched.description}`);
  }

  const list=[
    {name:'help',summary:'显示命令说明',async run(){
      for(const [name,text] of HELP)info(`${name.padEnd(16)}${text}`);
      info('不带 / 的任意文字会作为消息发给当前会话。');
    }},
    {name:'new',summary:'新建会话',async run(){
      const details=await createSession();
      info(`已新建会话 ${details.id.slice(0,8)}`);
    }},
    {name:'resume',summary:'恢复会话',async run(argument){
      if(!argument&&ui.terminal){
        const {manageSessions}=await import('./session-panel.mjs');
        return manageSessions(context,ui.terminal);
      }
      const details=argument?await openSession(argument):await selectSession();
      if(!details)return;
      info(`已进入会话 ${details.id.slice(0,8)}（${details.status}）`);
      await context.recover();
    }},
    {name:'model',summary:'选择本会话模型',async run(argument){
      if(argument)return applyModel(argument);
      return manageModels(context,saveModel,applyModel);
    }},
    {name:'providers',summary:'添加、刷新或删除供应商',async run(argument){
      if(argument&&argument!=='add')return problem('使用 /providers 管理连接，或 /providers add 新建');
      return manageModels(context,saveModel,applyModel,argument||'manage');
    }},
    {name:'context',summary:'上下文占用与构成',async run(){
      const data=await context.loadUsage();
      if(data)for(const row of contextLines(data))info(row);
    }},
    {name:'diff',summary:'浏览文件差异',run:argument=>showDiff(context,argument)},
    {name:'git',summary:'交互管理 Git 仓库',run:argument=>manageGit(context,argument)},
    {name:'keys',summary:'键盘操作',run(){
      info(['编辑    Alt+Enter 换行   Ctrl+R 搜历史   ↑↓ 取回输入',
        '补全    / 命令   @ 文件路径   Tab 补全   Esc 收起',
        '删除    Ctrl+W 前一词   Ctrl+U 到行首   Ctrl+K 到行尾',
        '执行    Enter 排队   /queue clear 取消排队   Esc 或 Ctrl+C 停止',
        '会话    /sessions 搜索   Ctrl+O 预览   Enter 继续',
        '模型    /model 搜索   Ctrl+P 管理   Ctrl+G 恢复全局'].join('\n'));
    }},
    {name:'tools',summary:'近期工具和耗时',run(){
      const rows=recentTools(state.details.events);
      info(rows.length?rows.join('\n'):'最近的会话记录中没有工具调用');
    }},
    {name:'queue',summary:'本机排队消息',run(){info('当前没有排队消息，执行中按 Enter 可排队');}},
    {name:'permissions',summary:'查看项目权限',run(){
      const mode=state.details.policy?.mode;
      const hint={ask_approval:'需要授权的操作逐次确认。',full_access:'部分写操作可直接执行，请核对当前项目。',read_only:'只能执行允许的只读操作。'};
      info([state.project.name+' · '+(label(mode)||'未配置'),hint[mode],
        '项目权限由各端共享，可在工作台调整。协作模式由 /team 切换。'].filter(Boolean).join('\n'));
    }},
    {name:'clear',summary:'仅清屏，保留当前对话',async run(){
      if(ui.terminal)ui.terminal.out.write('\r\n'.repeat(ui.terminal.out.rows||24)+'\x1b[H');
      info(`已保留当前会话 #${state.sessionId.slice(0,8)} · /new 新建对话`);
    }},
    {name:'agent',summary:'选择助手身份',async run(argument){
      if(argument)return applyAgent(argument);
      const data=await client.bots();
      const bots=Array.isArray(data?.bots)?data.bots:[];
      if(!bots.length)return info('还没有可用的助手身份');
      const index=await choose('选择助手身份',bots.map(bot=>({
        label:bot.name,
        description:`${bot.id===state.details?.bot?.id?'当前':bot.purpose||bot.template||''}`,
      })));
      if(index<0)return info('已取消');
      await applyAgent(bots[index].id);
    }},
    {name:'team',summary:'查看团队角色并切换协作模式',async run(argument){
      try{
        const roles=await client.teamRoles();
        const names=Array.isArray(roles)?roles.map(role=>role.name).filter(Boolean):[];
        info(names.length?`已登记团队角色 ${names.length} 个：${names.slice(0,12).join('、')}${names.length>12?'…':''}`:'还没有登记团队角色，委派前请先在 ApiX 中添加员工。');
      }catch(error){info(`团队角色读取失败：${reason(error)}`);}
      if(argument)return applyTeam(argument);
      const index=await choose(`协作模式（当前 ${state.workMode??'未知'}）`,WORK_MODES.map(mode=>({
        label:mode.value,description:mode.value===state.workMode?`当前 · ${mode.description}`:mode.description,
      })));
      if(index<0)return info('已取消');
      await applyTeam(WORK_MODES[index].value);
    }},
    {name:'skills',summary:'查看并启用/停用本项目技能',async run(){
      const skills=await client.skills(state.project.id);
      const list=Array.isArray(skills)?skills:[];
      if(!list.length)return info('本项目还没有安装技能');
      for(const skill of list){
        const name=skill?.manifest?.name??skill.id;
        info(`${skill.enabled?'●':'○'} ${name}${skill.error?`（${skill.error}）`:''}`);
      }
      const index=await choose('切换技能启用状态',list.map(skill=>({
        label:`${skill.enabled?'停用':'启用'} ${skill?.manifest?.name??skill.id}`,
        description:skill?.manifest?.description??skill.id,
      })));
      if(index<0)return info('已取消');
      const skill=list[index];
      if(skill.revision===null||skill.revision===undefined)return problem('该技能清单不可读，无法切换启用状态');
      const result=await client.setSkillEnabled(state.project.id,skill.id,{enabled:!skill.enabled,revision:skill.revision});
      info(`${skill?.manifest?.name??skill.id} 已${result?.enabled?'启用':'停用'}`);
    }},
    {name:'compact',summary:'压缩历史',async run(argument){
      await refresh();
      if(busy())return problem('本轮还在执行，结束或 /stop 之后再压缩');
      const details=state.details;
      info('正在压缩历史，需要一次模型调用…');
      applyDetails(await client.compactSession(state.sessionId,{version:details.version,...(argument?{focus:argument}:{})}));
      info(`已压缩至事件 #${state.details.compacted_through??'0'}`);
    }},
    {name:'status',summary:'显示连接与会话状态',async run(){
      await refresh();
      const details=state.details;
      const policy=details?.policy?.mode??'未知';
      const model=state.model?`${state.model}${state.providerName?`（${state.providerName}）`:''}`:'未配置';
      info(`连接：${client.origin}${options.started?'（由本终端自动启动）':'（复用已运行的服务）'}`);
      info(`项目：${state.project?.name??'未选择'}  ${state.project?.path??''}`);
      info(`会话：${state.sessionId??'无'}  ${details?.status??'未知'}${details?.busy?'（执行中）':''}`);
      info(`模型：${model}`);
      info(`身份：${state.bot||'未知'}    协作：${state.workMode||'未知'}`);
      info(`权限：${policy}    事件：${Array.isArray(details?.events)?details.events.length:0} 条`);
      if(state.usage?.last)info(state.usage.last);
      if(details?.attentionReason)info(`需要处理：${details.attentionReason}`);
      if(details?.pending)info(`待回答：${details.pending.kind}（${details.pending.question??'需要你的决定'}）`);
      info(`版本：apix ${version}    端口：${port}`);
    }},
    {name:'sessions',summary:'管理当前项目会话',async run(){
      const {manageSessions}=await import('./session-panel.mjs');
      await manageSessions(context,ui.terminal);
    }},
    {name:'usage',summary:'Token 统计与请求速度',async run(){
      const data=await context.loadUsage();
      if(data)for(const text of usageLines(data))info(text);
    }},
    {name:'recover',summary:'检查后继续当前会话',async run(){
      await refresh();
      if(!['stopped','attention'].includes(state.details.status))return info('当前会话无需恢复');
      return context.recover();
    }},
    {name:'stop',summary:'停止本轮执行',async run(){
      const details=state.details;
      if(!busy()&&!details?.pending)return info('当前没有正在进行的执行');
      applyDetails(await client.stopSession(state.sessionId));
      info('已请求停止本轮执行');
    }},
    {name:'exit',summary:'退出终端',async run(){
      state.closing=true;
      info('已退出 ApiX 终端');
    }},
  ];

    async function pick(){
    const index=await choose('选择命令',list.map(command=>({label:`/${command.name}`,description:command.summary})));
    if(index<0)return info('已取消');
    await list[index].run('');
  }

  return {list,pick,applyModel,applyAgent,applyTeam};
}
