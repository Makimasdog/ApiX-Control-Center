/**
 * session-prefs.mjs - 终端本地的会话别名与置顶偏好
 *
 * 所属层级：终端界面（TUI）
 * 核心功能：
 *   1. 读取一个项目的会话别名（重命名）与置顶标记
 *   2. 文件不可读写时降级为空偏好，不阻断会话面板
 *
 * 依赖关系：
 *   - 被 src/tui/session-panel.mjs 调用
 *   - 依赖 src/tui/client.mjs 的 dataDirectory（沿用 APIX_DATA_DIR）
 *
 * 约束：chat-history 只有 archive / delete / restore 三种写操作，服务端没有会话重命名和置顶字段，
 * 因此这两个偏好只记在本机终端，不写回服务，也不影响网页端显示的标题和排序。
 */
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {dataDirectory} from './client.mjs';

const FILE='tui-sessions.json';

/**
 * sessionPrefs - 读取当前项目的会话偏好，并返回写回函数
 * @param projectId - 项目 ID，别名和置顶按项目分开保存
 * @param file - 偏好文件路径，默认是数据目录下的 tui-sessions.json
 * @returns {prefs:{alias:Record<string,string>,pinned:Record<string,boolean>},save:()=>boolean}
 */
export function sessionPrefs(projectId,file=join(dataDirectory(),FILE)){
  const all=read(file);
  const saved=all[projectId]&&typeof all[projectId]==='object'?all[projectId]:{};
  const prefs={alias:Object.create(null),pinned:Object.create(null)};
  for(const [id,name] of Object.entries(saved.alias??{}))
    if(typeof name==='string'&&name.trim())prefs.alias[id]=name.trim();
  for(const [id,on] of Object.entries(saved.pinned??{}))if(on===true)prefs.pinned[id]=true;
  return {prefs,save};
  function save(){
    try{
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,JSON.stringify({...all,[projectId]:{alias:{...prefs.alias},pinned:{...prefs.pinned}}}),'utf8');
      return true;
    }catch{return false;}
  }
}

// 首次运行、目录不可读或文件损坏都按空偏好处理，偏好只是辅助信息，不值得拦住会话管理。
function read(file){
  try{
    const parsed=JSON.parse(readFileSync(file,'utf8'));
    return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:{};
  }catch{return {};}
}
