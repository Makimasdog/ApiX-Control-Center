import type { TeamPlan } from '../src/coordination/team-plan/types.js';

interface PreviewOptions {
  plan: TeamPlan;
  employees: {id:string; name:string; role?:string}[];
  onChange?(plan:TeamPlan): void;
}

export function manualAssigneeReasons(name:string, previous:string[]){
  const original=previous[0]?.trim();
  return [original?`用户手动指定为「${name}」（原推荐：${original}）`:`用户手动指定为「${name}」`];
}

export function mountTeamPlanPreview(container: HTMLElement, options: PreviewOptions) {
  const plan = structuredClone(options.plan);
  const root = document.createElement('section');
  root.className = 'team-plan-preview';
  const style = document.createElement('style');
  style.textContent = `
    .team-plan-preview, .team-plan-preview * { box-sizing:border-box; min-width:0; max-width:100%; overflow-wrap:anywhere }
    .team-plan-preview { display:grid; gap:12px; line-height:1.5 }
    .team-plan-preview article { display:grid; gap:10px; padding:14px; border:1px solid color-mix(in srgb,currentColor 22%,transparent); border-radius:12px }
    .team-plan-preview label { display:grid; gap:4px; font-size:14px }
    .team-plan-preview :is(input,textarea,select) { width:100%; padding:8px; font:inherit; border-radius:6px; border:1px solid color-mix(in srgb,currentColor 35%,transparent); background:transparent; color:inherit }
    .team-plan-preview textarea { resize:vertical }
    .team-plan-preview aside { border-inline-start:3px solid #ca8a04; padding:6px 10px; background:#ca8a0414 }
    .team-plan-preview small { white-space:pre-line }
  `;
  root.append(style);
  for (const warning of plan.warnings) {
    const note = document.createElement('aside');
    note.textContent = warning;
    root.append(note);
  }
  const snapshot = () => structuredClone(plan);
  plan.steps.forEach((step,index) => {
    const card = document.createElement('article');
    const heading = document.createElement('strong');
    heading.textContent = (index + 1) + ' · ' + step.id;
    card.append(heading);
    const evidence = document.createElement('small');
    evidence.textContent = ['历史样本 ' + step.historySamples + ' 次',...step.reasons].join('\n');
    const changed = () => {
      plan.fingerprint = '';
      step.reasons = [];
      step.historySamples = 0;
      evidence.textContent = '已修改，请重新校验以更新推荐依据';
      options.onChange?.(snapshot());
    };
    function field(name:string, value:string, update:(v:string)=>void, choices?:[string,string][], multiline=false, apply:()=>void=changed) {
      const label = document.createElement('label');
      label.textContent = name;
      const control = choices ? document.createElement('select') : multiline ? document.createElement('textarea') : document.createElement('input');
      if (choices) for (const [id,title] of choices) control.append(new Option(title,id));
      control.value = value;
      control.addEventListener(choices?'change':'input',()=>{update(control.value); apply();});
      label.append(control);
      card.append(label);
    }
    field('标题',step.title ?? step.id,v=>step.title=v);
    field('角色',step.role,v=>step.role=v);
    field('任务提示',step.prompt,v=>step.prompt=v,undefined,true);
    field('验收要求（每行一项）',step.acceptance.join('\n'),v=>step.acceptance=v.split('\n'),undefined,true);
    const problem = document.createElement('small');
    problem.setAttribute('role','alert');
    const validId = (id:string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
    const ambiguous = !step.dependsOn.every(validId);
    if (ambiguous || !validId(step.id)) problem.textContent = '步骤 ID 无效，请重新生成计划';
    field('依赖步骤 ID（逗号分隔）',step.dependsOn.join(', '),v=>{
      if (ambiguous || !validId(step.id)) return;
      const dependencies = v.split(/[,，]/).map(s=>s.trim()).filter(Boolean);
      problem.textContent = dependencies.every(validId) ? '' : '依赖 ID 无效，请用英文或中文逗号分隔，ID 内不能有空格、顿号或换行';
      step.dependsOn = dependencies;
    },undefined,true);
    card.append(problem);
    const employeeName = (id:string) => options.employees.find(m=>m.id===id)?.name ?? id;
    field('执行员工',step.employeeId,v=>{
      const previous=step.reasons.slice();
      plan.fingerprint='';
      step.employeeId=v;
      step.historySamples=0;
      step.reasons=manualAssigneeReasons(employeeName(v),previous);
      evidence.textContent=['历史样本 0 次',...step.reasons].join('\n');
      options.onChange?.(snapshot());
    },options.employees.map(m=>[m.id,[m.name,m.role].filter(Boolean).join(' · ')]),false,()=>{});
    card.append(evidence);
    root.append(card);
  });
  container.replaceChildren(root);
  return {getPlan:snapshot, destroy:()=>root.remove()};
}
