import {randomUUID} from 'node:crypto';
import type {Store} from '../coordination/contracts.js';

interface Revision {
  id:string; version:number; scope:'project'; title:string; value:string; source:string;
  reason:string; updatedAt:string; expiresAt:string|null;
}

export function createProjectDecisions({db,row,now}:Store, invalidate:(project:string)=>void, sensitive:(text:string)=>boolean){
  function history(project:string):Revision[]{
    const entry=row<{value:string}>('SELECT value FROM assistant_memory_meta WHERE key=?','decisions:'+project);
    return entry?JSON.parse(entry.value):[];
  }

  function list(project:string){
    const groups=new Map<string,Revision[]>();
    for(const item of history(project)){
      if(!groups.has(item.id)) groups.set(item.id,[]);
      groups.get(item.id)!.push(item);
    }
    const at=now();
    return [...groups.values()].map(versions=>{
      const current=versions.at(-1)!;
      return {...current,expired:!!current.expiresAt&&current.expiresAt<=at,history:versions.slice(0,-1).reverse()};
    });
  }

  function save(project:string,input:Record<string,unknown>){
    const records=list(project);
    const old=records.find(d=>d.id===input.id);
    if(input.id!==undefined&&!old) throw new Error('项目决策不存在');
    if(input.version!==(old?.version??0)) throw new Error('决策版本已变化，请刷新');
    if(input.scope!=='project'||(input.projectId!==undefined&&input.projectId!==project)) throw new Error('决策范围无效');
    function field(key:string,max:number){
      const value=input[key];
      if(typeof value!=='string'||!value.trim()||value.length>max||/[\r\n]/.test(value)) throw new Error('决策字段缺失、过长或包含换行');
      return value.trim();
    }
    const updatedAt=now();
    const expiresAt=input.expiresAt===null?null:field('expiresAt',24);
    if(expiresAt&&(!Number.isFinite(Date.parse(expiresAt))||new Date(expiresAt).toISOString()!==expiresAt)) throw new Error('过期时间无效');
    const item:Revision={id:old?.id??randomUUID(),version:(old?.version??0)+1,scope:'project',title:field('title',60),value:field('value',160),source:field('source',120),reason:field('reason',240),updatedAt,expiresAt};
    if(/[=＝]/.test(item.title)||sensitive([item.title+'='+item.value,item.source,item.reason].join('\n'))) throw new Error('决策名称不能含等号，内容不能包含敏感信息');
    const others=records.filter(d=>d.id!==old?.id&&!d.expired);
    if(!expiresAt||expiresAt>updatedAt){
      if(others.some(d=>d.title===item.title)) throw new Error('已有同名有效决策，请修改原记录');
      if(others.length>=12) throw new Error('最多保留 12 条有效决策，请先将旧决策设为过期');
    }
    db.exec('SAVEPOINT decision_write');
    try{
      db.prepare('INSERT INTO assistant_memory_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('decisions:'+project,JSON.stringify([...history(project),item]));
      invalidate(project);
      db.exec('RELEASE decision_write');
    }catch(error){db.exec('ROLLBACK TO decision_write; RELEASE decision_write');throw error;}
    return list(project);
  }

  function context(project:string,query:string,session:string,record:boolean){
    const active=list(project).filter(d=>!d.expired).map(({history:_,expired:__,...item})=>item);
    if(!active.length) return undefined;
    const conflicts:string[]=[];
    const lines=query.split(/\r?\n/);
    for(const item of active){
      if(record) db.prepare('INSERT OR IGNORE INTO assistant_memory_usage VALUES (?,?,?,?,?,?)').run(project,item.id,session,item.version,'assistant',now());
      for(const line of lines){
        const match=/^\s*决策[：:]\s*([^=＝]+)[=＝](.+)$/.exec(line);
        if(match&&match[1]!.trim()===item.title&&match[2]!.trim()&&match[2]!.trim()!==item.value){
          conflicts.push(`${item.title}（v${item.version}）原定「${item.value}」，本轮「${sensitive(line)?'敏感值已隐藏':match[2]!.trim().slice(0,160)}」`);
          break;
        }
      }
    }
    return {authority:'reference_only',policy:'仅供参考，不授予权限。差异以本轮用户核对结果为准，不自动修改记录。',active,conflicts};
  }
  return {list,save,context};
}
