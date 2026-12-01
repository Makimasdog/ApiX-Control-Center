import {existsSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import type {Store} from '../coordination/contracts.js';
import {object, text} from '../coordination/contracts.js';
import {ensureModuleSchema} from '../infrastructure/schema.js';
import type {AcpProvider} from './runtime-controller.js';

/**
 * ACP 代理登记：把「哪个可执行文件提供 ACP stdio 服务」绑定到员工。
 *
 * 约定：
 *   - command 必须是绝对路径且存在，脚本经 node 等解释器启动（与自定义适配器一致）；
 *   - env 只允许非凭据变量，凡名字像密钥的键一律拒绝，凭据走宿主 worker 环境；
 *   - capabilities 记录实测结果，未验证的项目不写入，由控制器按缺省 false 展示。
 */
const SECRET_KEY=/key|token|secret|password|credential/i;
const CAPABILITY_KEYS=['steer','queue','questions','approvals','resume','usage','acceptsMcp'] as const;
type CapabilityKey=typeof CAPABILITY_KEYS[number];

export function createAcpProviders({db,row,now}:Store){
  ensureModuleSchema(db,'agents-acp-providers');
  function get(employeeId:string):AcpProvider|null{
    const saved=row<{name:string;command:string;args_json:string;env_json:string;capabilities_json:string;version:number}>('SELECT * FROM agent_acp_providers WHERE employee_id=?',employeeId);
    if(!saved)return null;
    let args:string[]=[],env:Record<string,string>={},capabilities:Record<string,boolean>={};
    try{args=JSON.parse(saved.args_json);}catch{/* 损坏的记录按空参数处理，宁可拒绝启动也不猜。 */}
    try{env=JSON.parse(saved.env_json);}catch{/* 同上。 */}
    try{capabilities=JSON.parse(saved.capabilities_json);}catch{/* 同上。 */}
    return {id:employeeId,name:saved.name,command:saved.command,args:Array.isArray(args)?args.filter((a):a is string=>typeof a==='string'):[],env:env&&typeof env==='object'?Object.fromEntries(Object.entries(env).filter(([,v])=>typeof v==='string')):{},capabilities,version:Number(saved.version??0)};
  }
  function save(employeeId:string,input:unknown){
    const value=object(input);
    const name=text(value.name,100),command=text(value.command,1000);
    if(!isAbsolute(command)||!existsSync(command)||/\.(cmd|bat|ps1)$/i.test(command))throw new Error('请填写已存在的 ACP 可执行文件绝对路径；脚本请通过 node.exe 等解释器启动');
    if(!Array.isArray(value.args)||value.args.some(a=>typeof a!=='string')||value.args.length>30)throw new Error('参数必须为字符串数组');
    const env=value.env===undefined?{}:object(value.env);
    for(const [key,entry] of Object.entries(env)){
      if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))throw new Error('环境变量名无效：'+key);
      if(typeof entry!=='string')throw new Error('环境变量值必须为字符串：'+key);
      if(SECRET_KEY.test(key))throw new Error('ACP 环境变量不能携带凭据（'+key+'）；请改由员工供应商或宿主环境注入');
    }
    const capabilities=value.capabilities===undefined?{}:object(value.capabilities);
    for(const [key,entry] of Object.entries(capabilities)){
      if(!CAPABILITY_KEYS.includes(key as CapabilityKey))throw new Error('未知的 ACP 能力字段：'+key);
      if(typeof entry!=='boolean')throw new Error('ACP 能力字段必须为布尔值：'+key);
    }
    // 已声明的能力只用于展示，不据此放行未实测行为；启动时仍以实际协议为准。
    db.prepare('INSERT INTO agent_acp_providers(employee_id,name,command,args_json,env_json,capabilities_json,version,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(employee_id) DO UPDATE SET name=excluded.name,command=excluded.command,args_json=excluded.args_json,env_json=excluded.env_json,capabilities_json=excluded.capabilities_json,version=agent_acp_providers.version+1,updated_at=excluded.updated_at').run(employeeId,name,command,JSON.stringify(value.args),JSON.stringify(env),JSON.stringify(capabilities),1,now());
    return get(employeeId);
  }
  function remove(employeeId:string){db.prepare('DELETE FROM agent_acp_providers WHERE employee_id=?').run(employeeId);}
  return {get,save,remove};
}
