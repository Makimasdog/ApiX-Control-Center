import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyAllModuleSchemas } from '../../dist/src/infrastructure/schema.js';

export function openDatabase(dataDir) {
  // 创建 SQLite 数据库连接，启用 WAL 模式（并发读优化）和外键约束
  const db = new DatabaseSync(join(dataDir, "apix.sqlite"));
  // Schema 迁移版本 1：创建基础表（项目、任务、审批、运行、事件、产物）
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), runtime TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), action TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), runtime TEXT NOT NULL, status TEXT NOT NULL, status_source TEXT NOT NULL, pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER, stop_requested_at TEXT);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), source TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);`);
  db.prepare("INSERT OR IGNORE INTO schema_migrations(version) VALUES (1)").run();
  // Schema 迁移版本 2：为 approvals 表添加 target_path 和 prompt_hash 字段
  // 用途：审批时记录目标路径和提示词哈希，防止任务内容被篡改后再批准
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=2").get()) {
    db.exec("BEGIN");
    try {
      db.exec("ALTER TABLE approvals ADD COLUMN target_path TEXT; ALTER TABLE approvals ADD COLUMN prompt_hash TEXT");
      for (const pending of db.prepare("SELECT a.id,t.prompt,p.path FROM approvals a JOIN tasks t ON t.id=a.task_id JOIN projects p ON p.id=t.project_id WHERE a.status='pending'").all()) {
        db.prepare("UPDATE approvals SET target_path=?,prompt_hash=? WHERE id=?").run(pending.path, createHash("sha256").update(pending.prompt).digest("hex"), pending.id);
      }
      db.prepare("INSERT INTO schema_migrations(version) VALUES (2)").run();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 3：创建 employees 表，为 tasks 添加 employee_id 字段
  // 用途：引入「员工」概念，每个 Agent 实例对应一个员工账户
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=3").get()) {
    db.exec("BEGIN");
    try {
      db.exec("CREATE TABLE employees (id TEXT PRIMARY KEY, name TEXT NOT NULL, runtime TEXT NOT NULL, role TEXT NOT NULL, department TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
      db.exec("ALTER TABLE tasks ADD COLUMN employee_id TEXT REFERENCES employees(id)");
      db.prepare("INSERT INTO schema_migrations(version) VALUES (3)").run();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 4：创建 plans、task_dependencies、workspaces 表
  // 用途：支持多步骤协作计划、任务依赖关系、Git worktree 隔离工作区
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=4").get()) {
    db.exec("BEGIN");
    try {
      db.exec("CREATE TABLE plans (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), goal TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE task_dependencies (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on_id TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(task_id,depends_on_id)); CREATE TABLE workspaces (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL); ALTER TABLE tasks ADD COLUMN plan_id TEXT REFERENCES plans(id); ALTER TABLE tasks ADD COLUMN workspace_path TEXT; ALTER TABLE tasks ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'pending';");
      db.prepare("INSERT INTO schema_migrations(version) VALUES (4)").run();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 5：创建 departments、project_repositories、workflow_packs、meetings 等表
  // 用途：支持部门管理、多仓库协作、工作流模板、评审会议等高级功能
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=5").get()) {
    db.exec("BEGIN");
    try {
      db.exec(`CREATE TABLE departments (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, manager_id TEXT REFERENCES employees(id), created_at TEXT NOT NULL);
CREATE TABLE project_repositories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, path TEXT NOT NULL, UNIQUE(project_id,path));
CREATE TABLE workflow_packs (id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, definition TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(id,version));
CREATE TABLE meetings (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id), topic TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE meeting_items (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id), task_id TEXT NOT NULL REFERENCES tasks(id), UNIQUE(meeting_id,task_id));
CREATE TABLE shared_artifacts (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id), task_id TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE integration_reviews (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id), repository_path TEXT NOT NULL, status TEXT NOT NULL, report TEXT NOT NULL, workspace_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
ALTER TABLE workspaces ADD COLUMN base_sha TEXT;
ALTER TABLE integration_reviews ADD COLUMN base_sha TEXT;
ALTER TABLE tasks ADD COLUMN repository_id TEXT REFERENCES project_repositories(id);
ALTER TABLE tasks ADD COLUMN department_id TEXT REFERENCES departments(id);
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work';
ALTER TABLE plans ADD COLUMN pack_id TEXT;
ALTER TABLE plans ADD COLUMN pack_version INTEGER;
ALTER TABLE plans ADD COLUMN mode TEXT NOT NULL DEFAULT 'director';`);
      db.prepare("INSERT INTO schema_migrations(version) VALUES (5)").run();
      db.prepare("INSERT INTO workflow_packs(id,version,name,definition,created_at) VALUES (?,?,?,?,?)").run("development", 1, "软件开发协作", JSON.stringify({ steps: [
        { prompt: "分析需求并设计实施方案：{goal}", dependsOn: [] },
        { prompt: "实现主要功能：{goal}", dependsOn: [0] },
        { prompt: "并行编写测试并验证：{goal}", dependsOn: [0] },
        { prompt: "审查实现与测试结果，给出结论：{goal}", dependsOn: [1, 2] },
      ] }), new Date().toISOString());
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 6：创建 conversations、memories、memory_revisions、memory_fts 表
  // 用途：支持对话历史、项目记忆（带全文检索 FTS5）、记忆版本追踪
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=6").get()) {
    db.exec("BEGIN");
    try {
      db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
ALTER TABLE tasks ADD COLUMN conversation_id TEXT REFERENCES conversations(id);
ALTER TABLE tasks ADD COLUMN resumes_task_id TEXT REFERENCES tasks(id);
ALTER TABLE employees ADD COLUMN deleted_at TEXT;
CREATE TABLE project_profiles (project_id TEXT PRIMARY KEY REFERENCES projects(id), summary TEXT NOT NULL DEFAULT '', goals TEXT NOT NULL DEFAULT '', constraints TEXT NOT NULL DEFAULT '', decisions TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
CREATE TABLE memories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT REFERENCES tasks(id), scope TEXT NOT NULL CHECK(scope IN ('task','project')), category TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, source TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE memory_revisions (memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE, version INTEGER NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(memory_id,version));
CREATE TABLE memory_fts(rowid INTEGER PRIMARY KEY,title TEXT NOT NULL,content TEXT NOT NULL);
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memory_fts(rowid,title,content) VALUES (new.rowid,new.title,new.content); END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN DELETE FROM memory_fts WHERE rowid=old.rowid; INSERT INTO memory_fts(rowid,title,content) VALUES (new.rowid,new.title,new.content); END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN DELETE FROM memory_fts WHERE rowid=old.rowid; END;`);
      for (const task of db.prepare("SELECT id,project_id,prompt,created_at,updated_at FROM tasks WHERE plan_id IS NULL ORDER BY created_at,id").all()) {
        const conversationId = randomUUID();
        db.prepare("INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(conversationId, task.project_id, task.prompt.slice(0, 80), task.created_at, task.updated_at);
        db.prepare("UPDATE tasks SET conversation_id=? WHERE id=?").run(conversationId, task.id);
      }
      db.prepare("INSERT INTO schema_migrations(version) VALUES (6)").run();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 7：创建 director_threads、director_messages、director_proposals 表
  // 用途：支持 Director 主 Agent 对话线程、消息记录、规划提案
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=7").get()) {
    db.exec("BEGIN");
    try {
      db.exec(`CREATE TABLE director_threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE director_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES director_threads(id), role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'complete', created_at TEXT NOT NULL);
CREATE TABLE director_proposals (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES director_threads(id), source_message_id TEXT NOT NULL REFERENCES director_messages(id), goal TEXT NOT NULL, steps_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', version INTEGER NOT NULL DEFAULT 1, plan_id TEXT REFERENCES plans(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
ALTER TABLE memories ADD COLUMN source_message_id TEXT REFERENCES director_messages(id);`);
      db.prepare("INSERT INTO schema_migrations(version) VALUES (7)").run();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 8：创建 agent_mailboxes、agent_messages、agent_locks 等表
  // 用途：实现 Agent 间异步消息通信（信箱机制）和分布式锁（租约锁）
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=8").get()) {
    db.exec("BEGIN");
    try {
      db.exec(`CREATE TABLE agent_mailboxes (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      role TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      PRIMARY KEY(project_id,agent_id)
    );
    CREATE TABLE agent_messages (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      correlation_id TEXT,
      reply_to TEXT REFERENCES agent_messages(id),
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id),
      conversation_id TEXT REFERENCES conversations(id),
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      payload TEXT NOT NULL,
      payload_bytes INTEGER NOT NULL,
      context_tokens INTEGER,
      timeout_ms INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      next_retry_at TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      acknowledged_at TEXT,
      completed_at TEXT,
      UNIQUE(project_id,idempotency_key)
    );
    CREATE INDEX agent_messages_inbox ON agent_messages(project_id,to_agent,status,created_at);
    CREATE INDEX agent_messages_correlation ON agent_messages(project_id,correlation_id,created_at);
    CREATE TABLE agent_message_attempts (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES agent_messages(id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(message_id,attempt_no)
    );
    CREATE TABLE agent_message_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT REFERENCES agent_messages(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor_agent TEXT,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX agent_message_events_project ON agent_message_events(project_id,id);
    CREATE TABLE agent_message_artifacts (
      message_id TEXT NOT NULL REFERENCES agent_messages(id) ON DELETE CASCADE,
      artifact_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      digest TEXT NOT NULL,
      excerpt TEXT NOT NULL DEFAULT '',
      source_task_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY(message_id,artifact_id)
    );
    CREATE TABLE agent_locks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      resource_type TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      owner_agent_id TEXT NOT NULL,
      task_id TEXT REFERENCES tasks(id),
      lease_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      released_at TEXT
    );
    CREATE UNIQUE INDEX agent_locks_active_resource ON agent_locks(project_id,resource_type,resource_key) WHERE released_at IS NULL;
    CREATE INDEX agent_locks_owner ON agent_locks(project_id,owner_agent_id,released_at);
    INSERT INTO schema_migrations(version) VALUES (8);`);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 9：创建 coordination_sessions、coordination_turns、coordination_events 表
  // 用途：支持多 Agent 协调会话、轮次记录、事件追踪
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=9").get()) {
    db.exec("BEGIN");
    try {
      db.exec(`CREATE TABLE coordination_sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
      status TEXT NOT NULL, requirements_json TEXT NOT NULL, revision INTEGER NOT NULL,
      confirmed_revision INTEGER, plan_id TEXT REFERENCES plans(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX coordination_sessions_project ON coordination_sessions(project_id,updated_at);
    CREATE TABLE coordination_turns (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES coordination_sessions(id),
      role TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX coordination_turns_session ON coordination_turns(session_id,created_at);
    CREATE TABLE coordination_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES coordination_sessions(id),
      kind TEXT NOT NULL, ref_type TEXT, ref_id TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX coordination_events_session ON coordination_events(session_id,id);
    CREATE TABLE coordination_plan_briefs (
      plan_id TEXT PRIMARY KEY REFERENCES plans(id), session_id TEXT NOT NULL REFERENCES coordination_sessions(id),
      revision INTEGER NOT NULL, requirements_json TEXT NOT NULL
    );
    INSERT INTO schema_migrations(version) VALUES (9);`);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 10：为 agent_messages 添加 target_task_id、target_run_id、source_run_id
  // 用途：消息与具体任务/运行绑定，支持跨 Agent 消息路由
  if (!db.prepare("SELECT version FROM schema_migrations WHERE version=10").get()) {
    db.exec("BEGIN");
    try {
      db.exec(`ALTER TABLE agent_messages ADD COLUMN target_task_id TEXT REFERENCES tasks(id);
      ALTER TABLE agent_messages ADD COLUMN target_run_id TEXT REFERENCES runs(id);
      ALTER TABLE agent_messages ADD COLUMN source_run_id TEXT REFERENCES runs(id);
      ALTER TABLE runs ADD COLUMN mailbox_seen_at TEXT;
      CREATE INDEX agent_messages_run ON agent_messages(project_id,to_agent,target_task_id,target_run_id,status);
      INSERT INTO schema_migrations(version) VALUES (10);`);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // Schema 迁移版本 11：为 tasks 添加 input_commit、delivery_commit、delivery_fingerprint
  // 用途：记录任务输入时的 Git commit、交付时的 commit、交付物指纹（防篡改）
  if(!db.prepare('SELECT version FROM schema_migrations WHERE version=11').get()) {
    db.exec('BEGIN');
    try {
      db.exec(`ALTER TABLE tasks ADD COLUMN input_commit TEXT;
      ALTER TABLE tasks ADD COLUMN delivery_commit TEXT;
      ALTER TABLE tasks ADD COLUMN delivery_fingerprint TEXT;
      ALTER TABLE workspaces ADD COLUMN common_dir TEXT;
      CREATE TABLE code_handoffs(task_id TEXT PRIMARY KEY REFERENCES tasks(id),status TEXT NOT NULL,base_sha TEXT NOT NULL,input_commit TEXT NOT NULL,report TEXT NOT NULL,updated_at TEXT NOT NULL);
      INSERT INTO schema_migrations(version) VALUES (11);`);
      db.exec('COMMIT');
    } catch(error){db.exec('ROLLBACK');throw error;}
  }
  // Schema 迁移版本 12：创建 execution_settings、runtime_pauses 表
  // 用途：支持执行控制（项目级配额、暂停状态）、运行时暂停记录
  if(!db.prepare('SELECT version FROM schema_migrations WHERE version=12').get()) {
    db.exec('BEGIN');
    try {
      db.exec(`ALTER TABLE tasks ADD COLUMN queue_reason TEXT;
      ALTER TABLE tasks ADD COLUMN recovery_fingerprint TEXT;
      CREATE TABLE execution_settings(project_id TEXT PRIMARY KEY REFERENCES projects(id),project_limit INTEGER NOT NULL,employee_limit INTEGER NOT NULL,paused INTEGER NOT NULL,version INTEGER NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE runtime_pauses(project_id TEXT NOT NULL REFERENCES projects(id),runtime TEXT NOT NULL,paused INTEGER NOT NULL,reason TEXT NOT NULL,source_run_id TEXT REFERENCES runs(id),updated_at TEXT NOT NULL,PRIMARY KEY(project_id,runtime));
      INSERT INTO schema_migrations VALUES (12);`);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // Schema 迁移版本 13：为 runs 添加 finalized_at、stop_evidence
  // 用途：Run 终态只允许写入一次（CAS）；停止证据与终态时间分开记录，供恢复和界面核对
  if(!db.prepare('SELECT version FROM schema_migrations WHERE version=13').get()) {
    db.exec('BEGIN');
    try {
      db.exec(`ALTER TABLE runs ADD COLUMN finalized_at TEXT;
      ALTER TABLE runs ADD COLUMN stop_evidence TEXT;
      INSERT INTO schema_migrations VALUES (13);`);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // Schema 迁移版本 14：为核心热表补索引
  // 用途：events/artifacts/tasks/runs 是每次快照、恢复、任务详情的必经路径，
  // 此前没有任何索引，全部依赖全表扫。索引是纯加法，不改变任何语义。
  if(!db.prepare('SELECT version FROM schema_migrations WHERE version=14').get()) {
    db.exec('BEGIN');
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS events_run ON events(run_id,id);
      CREATE INDEX IF NOT EXISTS artifacts_run ON artifacts(run_id);
      CREATE INDEX IF NOT EXISTS artifacts_created ON artifacts(created_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_project_status ON tasks(project_id,status);
      CREATE INDEX IF NOT EXISTS tasks_plan ON tasks(plan_id);
      CREATE INDEX IF NOT EXISTS tasks_conversation ON tasks(conversation_id);
      CREATE INDEX IF NOT EXISTS tasks_employee_status ON tasks(employee_id,status);
      CREATE INDEX IF NOT EXISTS runs_task ON runs(task_id);
      CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
      CREATE INDEX IF NOT EXISTS shared_artifacts_task ON shared_artifacts(task_id);
      CREATE INDEX IF NOT EXISTS shared_artifacts_plan ON shared_artifacts(plan_id);
      INSERT INTO schema_migrations VALUES (14);`);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // Schema 迁移版本 15：为 agent_messages 添加消息链字段 root_task_id、parent_message_id、hop
  // 用途：Agent 消息链跳数熔断——沿父消息继承链路计数，hop 超上限时拦截投递（防环形派活失控）
  // 说明：原分支占用 13，合并时改号为 15，避免已升级到 14 的库跳过建列。
  if(!db.prepare('SELECT version FROM schema_migrations WHERE version=15').get()) {
    db.exec('BEGIN');
    try {
      db.exec(`ALTER TABLE agent_messages ADD COLUMN root_task_id TEXT;
      ALTER TABLE agent_messages ADD COLUMN parent_message_id TEXT REFERENCES agent_messages(id);
      ALTER TABLE agent_messages ADD COLUMN hop INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX agent_messages_chain ON agent_messages(root_task_id,hop);
      INSERT INTO schema_migrations VALUES (15);`);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // Schema 迁移版本 16：Bot 身份层
  // 用途：assistant_sessions 增加 bot_id（空值由 bot-registry 归入默认 Bot），
  // personal_work_memory 增加 bot_id 以隔离个人记忆。迁移前做一致性备份，失败即中止升级。
  if(!db.prepare('SELECT version FROM schema_migrations WHERE version=16').get()) {
    const backup=join(dataDir,`apix.sqlite.bak-${new Date().toISOString().replace(/[:.]/g,'-')}`);
    db.exec(`VACUUM INTO '${backup.replace(/'/g,"''")}'`);
    db.exec('BEGIN');
    try {
      const tableExists=table=>Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
      const hasColumn=(table,column)=>tableExists(table)&&db.prepare(`PRAGMA table_info(${table})`).all().some(item=>item.name===column);
      if(tableExists('assistant_sessions')&&!hasColumn('assistant_sessions','bot_id'))db.exec('ALTER TABLE assistant_sessions ADD COLUMN bot_id TEXT');
      if(tableExists('personal_work_memory')&&!hasColumn('personal_work_memory','bot_id'))db.exec('ALTER TABLE personal_work_memory ADD COLUMN bot_id TEXT');
      db.exec('INSERT INTO schema_migrations VALUES (16)');
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // 模块表统一预热：所有 CREATE TABLE 文本集中在 src/infrastructure/schema.ts。
  // 在迁移块之后执行一次，保证新装与升级走同一套模块建表逻辑，
  // 也让启动顺序不再取决于各模块工厂被实例化的先后。
  applyAllModuleSchemas(db);

  // 数据库查询辅助函数
  // 预编译语句缓存：node:sqlite 的 prepare 每次都要解析 SQL。
  // 本进程的 SQL 是静态字符串集合，编译一次即可复用；上限防止异常入参把内存撑大。
  const statements = new Map();
  const STATEMENT_CACHE_LIMIT = 800;
  const prep = (sql) => {
    const cached = statements.get(sql);
    if (cached) return cached;
    const statement = db.prepare(sql);
    if (statements.size >= STATEMENT_CACHE_LIMIT) statements.clear();
    statements.set(sql, statement);
    return statement;
  };
  const rows = (sql, ...params) => prep(sql).all(...params);
  const row = (sql, ...params) => prep(sql).get(...params);

  return { db, row, rows };
}
