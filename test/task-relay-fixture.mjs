import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';

export async function seedRelay(h) {
  const agent = name => h.request('/api/employees', {name, runtime: 'pi', role: 'Worker', department: 'QA'});
  const source = await agent('原执行者');
  const target = await agent('接手人');
  const at = new Date().toISOString();
  const db = new DatabaseSync(join(h.dir, 'data', 'apix.sqlite'));
  try {
    db.prepare('INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run('relay-chat',h.projectId,'原会话',at,at);
    db.prepare('INSERT INTO tasks(id,project_id,employee_id,runtime,prompt,status,result,created_at,updated_at,conversation_id) VALUES (?,?,?,?,?,?,?,?,?,?)').run('relay-source',h.projectId,source.id,'pi','修复加法 token=fixtureValue','failed','已检查加法，断言失败',at,at,'relay-chat');
    db.prepare('INSERT INTO runs(id,task_id,runtime,status,status_source,started_at,ended_at,exit_code) VALUES (?,?,?,?,?,?,?,?)').run('relay-run','relay-source','pi','failed','exit',at,at,1);
  } finally { db.close(); }
  return target.id;
}
