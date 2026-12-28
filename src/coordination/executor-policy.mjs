import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const subject = id => `executor:${id}`;
const guidance = '请项目所有者在「项目执行方式 → 执行器授权」中核对并授权';

export function createExecutorPolicy({ db, row, rows, now, memory, commandFor, runtimeSettings, acpProviders }) {
  migrate();
  return { list, save, assertAllowed, assertEmployee, sessionAccess, describe };

  function assertEmployee(projectId, id) {
    const temporary = id.startsWith('subagent:');
    const runtime = temporary ? id.slice('subagent:'.length) : row('SELECT runtime FROM employees WHERE id=?',id)?.runtime;
    assertAllowed(projectId, id, runtime, runtimeSettings(id).backend);
  }

  function sessionAccess(agent) {
    if (!agent.enabled) return { defaultAuthorized:false, projects:{} };
    const current = describe(null, agent);
    const projects = rows('SELECT project_id,mode,executor_identity FROM apix_policies WHERE subject=?',subject(agent.id));
    return { defaultAuthorized:current.authorized, projects:Object.fromEntries(projects.map(p=>[p.project_id,
      p.mode === 'full_access' && current.available && p.executor_identity === current.identity])) };
  }

  function list(projectId) {
    return rows('SELECT id,name,runtime FROM employees WHERE enabled=1 AND deleted_at IS NULL ORDER BY name')
      .map(agent => describe(projectId, agent));
  }

  function describe(projectId, agent) {
    const { id, runtime } = agent;
    const saved = row('SELECT mode,version,executor_identity FROM apix_policies WHERE project_id=? AND subject=?', projectId, subject(id));
    const { backend } = runtimeSettings(id);
    const provider = backend === 'acp' ? acpProviders.get(id) : null;
    const command = backend === 'acp' ? provider && { executable: provider.command, prefix: provider.args } : commandFor(runtime);
    const entry = process.env[`APIX_${runtime.toUpperCase()}_ENTRY`];
    const explicitEntry = !!entry && (command?.executable === entry || command?.prefix[0] === entry);
    const manual = !id.startsWith('runtime:') || !!provider || explicitEntry || !!row('SELECT id FROM apix_adapters WHERE id=?',runtime);
    const identity = command && fingerprint(id, runtime, backend, command, provider);
    const authorized = saved ? saved.mode === 'full_access' && saved.executor_identity === identity : manual;
    const script = command?.prefix[0];
    const executable = script && isAbsolute(script) && /\.[cm]?js$/i.test(script) ? `${command.executable} → ${script}` : command?.executable ?? '';
    return { ...agent, backend, discovered: !manual && !!command, available: !!identity, authorized,
      source: saved ? saved.mode === 'read_only' ? 'revoked' : authorized ? 'owner' : 'changed' : manual ? 'manual' : 'none',
      version: saved?.version ?? 0, identity: identity ?? null, executable };
  }

  function save(projectId, input) {
    if (!row('SELECT id FROM projects WHERE id=?', projectId)) throw new Error('项目不存在');
    if (typeof input?.id !== 'string' || typeof input.authorized !== 'boolean') throw new Error('请选择执行器并明确授权或撤销');
    const agent = row('SELECT id,name,runtime FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL', input.id);
    if (!agent) throw new Error('执行器不存在或已停用');
    const current = describe(projectId, agent);
    if (current.version !== input.version || current.identity !== input.identity) throw new Error('执行器或授权已变化，请刷新后重新核对');
    if (input.authorized && !current.available) throw new Error('执行器不可用，无法授权');
    store(projectId, current, input.authorized, 'user');
    return describe(projectId, agent);
  }

  function store(projectId, current, authorized, source) {
    const { id, identity, version } = current;
    db.prepare(`INSERT INTO apix_policies(project_id,subject,mode,version,updated_at,executor_identity) VALUES (?,?,?,?,?,?)
      ON CONFLICT(project_id,subject) DO UPDATE SET mode=excluded.mode,version=excluded.version,updated_at=excluded.updated_at,executor_identity=excluded.executor_identity`)
      .run(projectId, subject(id), authorized ? 'full_access' : 'read_only', version+1, now(), authorized ? identity : null);
    memory.append(projectId, projectId, 'executor.changed', { id, authorized, version:version+1, source }, source === 'user' ? 'user' : 'apix');
  }

  function assertAllowed(projectId, employeeId, runtime, backend, expected) {
    // 临时子代理和无员工的旧任务执行 CLI，不能借用同名员工的 ACP 授权。
    const id = !employeeId || employeeId.startsWith('subagent:') ? `runtime:${runtime}` : employeeId;
    const agent = row('SELECT id,name,runtime FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL', id);
    if (!agent || agent.runtime !== runtime || (employeeId?.startsWith('subagent:') && employeeId !== `subagent:${runtime}`)) throw new Error(`执行器身份不匹配，${guidance}`);
    const current = describe(projectId, agent);
    if (!current.authorized || !current.available || current.backend !== backend || (expected && current.identity !== expected)) {
      throw new Error(`${agent.name} 未获本项目执行授权、不可用或配置已变化，${guidance}`);
    }
    return current.identity;
  }

  function migrate() {
    if (rows('PRAGMA table_info(apix_policies)').some(c => c.name === 'executor_identity')) return;
    db.exec('SAVEPOINT executor_upgrade');
    try {
      db.exec('ALTER TABLE apix_policies ADD COLUMN executor_identity TEXT');
      // 仅升级时读取旧的明示授权。此后修改权限档位、开启工作流都不能代替执行器授权。
      const legacy = rows(`SELECT p.project_id,p.subject FROM apix_policies p WHERE p.subject LIKE 'runtime:%' AND p.version>0 AND p.mode<>'read_only'
        AND EXISTS (SELECT 1 FROM apix_ledger l WHERE l.project_id=p.project_id AND l.aggregate_id=p.project_id
          AND l.kind='permission.changed' AND l.actor='user' AND json_extract(l.payload,'$.subject')=p.subject
          AND json_extract(l.payload,'$.mode')=p.mode AND json_extract(l.payload,'$.version')=p.version)`);
      if (row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='apix_workflows'")) {
        for (const entry of rows('SELECT project_id,body FROM apix_workflows')) {
          const workflow = JSON.parse(entry.body);
          if (workflow.enabled !== true) continue;
          for (const id of workflow.employeeIds ?? []) if (id.startsWith('runtime:')) legacy.push({project_id:entry.project_id,subject:id});
        }
      }
      for (const {project_id:projectId,subject:id} of legacy) {
        const agent = row('SELECT id,name,runtime FROM employees WHERE id=? AND enabled=1 AND deleted_at IS NULL', id);
        if (!agent || row("SELECT 1 FROM apix_policies WHERE project_id=? AND subject=? AND mode='read_only'",projectId,id)) continue;
        const current = describe(projectId, agent);
        if (!current.version && current.available) store(projectId, current, true, 'upgrade');
      }
      db.exec('RELEASE executor_upgrade');
    } catch (error) {
      db.exec('ROLLBACK TO executor_upgrade; RELEASE executor_upgrade');
      throw error;
    }
  }
}

function fingerprint(id, runtime, backend, command, provider) {
  try {
    const files = [command.executable, ...command.prefix.filter(isAbsolute)].map(path => {
      const real = realpathSync.native(path);
      const { size, mtimeMs, dev, ino } = statSync(real);
      return [real, size, mtimeMs, dev, ino];
    });
    return createHash('sha256').update(JSON.stringify([id, runtime, backend, command, files, provider?.version, provider?.env])).digest('hex');
  } catch { return null; }
}
