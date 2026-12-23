import { randomUUID } from 'node:crypto';
import { sensitiveMemory } from '../../dist/src/assistant/project-memory.js';
import { projectDirectory, sameProjectDirectory } from './project-folders.mjs';
import { listProjectFiles, readProjectFilePreview } from './project-files.mjs';
import { readWorkspaceReaderFile } from './file-reader.mjs';
import {
  saveProjectFile,
  createProjectEntry,
  renameProjectEntry,
  moveProjectEntry,
  searchProjectFiles,
  replaceInProjectFiles,
  getProjectFileGitMarkers,
  getProjectFileGitHistory,
} from './project-editor.mjs';

export function createProjectService({ db, row, rows, now }, ensureMailbox) {
  // ===== 对话管理 =====
  /**
   * createConversation - 创建新对话
   *
   * @param {Object} input - { projectId, title }
   * @returns {string} 对话 ID
   *
   * 对话是任务的容器，一个对话可以有多个任务（多轮交互）
   */
  function createConversation(input) {
    const project = row("SELECT id FROM projects WHERE id=?", input.projectId);
    if (!project) throw new Error("项目不存在");
    const id = randomUUID();
    const title = String(input.title ?? "").trim().slice(0, 80) || "新对话";
    db.prepare("INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(id, project.id, title, now(), now());
    return id;
  }

  function renameConversation(id, input) {
    const title = String(input.title ?? "").trim().slice(0, 80);
    if (!title || !db.prepare("UPDATE conversations SET title=?,updated_at=? WHERE id=?").run(title, now(), id).changes) throw new Error("对话不存在或标题为空");
  }

  function projectAtDirectory(path,exceptId){return rows('SELECT id,path FROM projects').find(p=>p.id!==exceptId&&sameProjectDirectory(p.path,path));}
  // ===== 项目管理 =====
  /**
   * createProject - 创建新项目
   *
   * @param {Object} input - { name, path, description, createDirectory }
   * @returns {string} 项目 ID
   *
   * 项目是任务和协作的顶层容器，绑定本地目录
   * 创建时自动为 director 和所有员工创建信箱
   */
  function createProject(input) {
    const name = String(input.name ?? "").trim().slice(0, 100);
    if (!name) throw new Error("请填写项目名称");
    const path = projectDirectory(input.path,input.createDirectory===true);
    if(projectAtDirectory(path))throw new Error('该文件夹已添加为项目，请直接选择已有项目');
    const id = randomUUID();
    db.prepare("INSERT INTO projects(id,name,path,description,created_at) VALUES (?,?,?,?,?)").run(id, name, path, String(input.description ?? "").slice(0, 500), now());
    ensureMailbox(id, "apix-director", "director");
    ensureMailbox(id, "system", "system");
    for (const employee of rows("SELECT id,role FROM employees WHERE deleted_at IS NULL")) ensureMailbox(id, employee.id, /review|审查|评审/i.test(employee.role) ? "reviewer" : "employee");
    return id;
  }
  function updateProject(id, input) {
    const existing = row("SELECT * FROM projects WHERE id=?", id);
    if (!existing) throw new Error("项目不存在");
    const name = String(input.name ?? "").trim().slice(0, 100);
    if (!name) throw new Error('请填写项目名称');
    const path = projectDirectory(input.path);
    if(projectAtDirectory(path,id))throw new Error('该文件夹已添加为其他项目，请选择不同目录');
    if (!sameProjectDirectory(path,existing.path) && row("SELECT id FROM tasks WHERE project_id=? AND status IN ('awaiting_approval','queued','running','stopping','unknown') LIMIT 1", id)) throw new Error("该项目有待处理或运行中的任务，暂不能修改目录");
    db.prepare("UPDATE projects SET name=?,path=?,description=? WHERE id=?").run(name, path, String(input.description ?? "").slice(0, 500), id);
  }

  function safeProfile(profile){if(!profile)return profile;return Object.fromEntries(Object.entries(profile).map(([key,value])=>[key,typeof value==='string'&&sensitiveMemory(value)?'[敏感资料已隔离]':value]));}
  function saveProjectProfile(projectId, input) {
    if (!row("SELECT id FROM projects WHERE id=?", projectId)) throw new Error("项目不存在");
    const existing = row("SELECT version FROM project_profiles WHERE project_id=?", projectId);
    const expectedVersion = Number(input.version);
    if (!Number.isInteger(expectedVersion) || expectedVersion !== (existing?.version ?? 0)) throw new Error("项目档案已变化，请刷新后再保存");
    const fields = ["summary", "goals", "constraints", "decisions"].map((key) => String(input[key] ?? "").trim().slice(0, 5000));
    if(fields.some(sensitiveMemory))throw new Error('项目档案不能包含敏感内容');
    const version = expectedVersion + 1;
    db.prepare("INSERT INTO project_profiles(project_id,summary,goals,constraints,decisions,version,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET summary=excluded.summary,goals=excluded.goals,constraints=excluded.constraints,decisions=excluded.decisions,version=excluded.version,updated_at=excluded.updated_at").run(projectId, ...fields, version, now());
  return { version };
  }

  function projectFileTree(projectId, relativePath = '', showHidden = false) {
    const project = row('SELECT * FROM projects WHERE id=?', projectId);
    if (!project) throw new Error('项目不存在');
    return listProjectFiles(project.path, relativePath, {showHidden});
  }

  function projectFileContent(projectId, relativePath = '') {
    const project = row('SELECT * FROM projects WHERE id=?', projectId);
    if (!project) throw new Error('项目不存在');
    return readProjectFilePreview(project.path, relativePath);
  }

  function projectFileReaderContent(projectId, relativePath = '') {
    const project = row('SELECT * FROM projects WHERE id=?', projectId);
    if (!project) throw new Error('项目不存在');
    return readWorkspaceReaderFile(project.path, relativePath);
  }

  function requireProject(projectId) {
    const project = row('SELECT * FROM projects WHERE id=?', projectId);
    if (!project) throw new Error('项目不存在');
    return project;
  }

  function projectFileSave(projectId, payload = {}) {
    return saveProjectFile(requireProject(projectId).path, payload);
  }

  function projectFileCreate(projectId, payload = {}) {
    return createProjectEntry(requireProject(projectId).path, payload);
  }

  function projectFileRename(projectId, payload = {}) {
    return renameProjectEntry(requireProject(projectId).path, payload);
  }

  function projectFileMove(projectId, payload = {}) {
    return moveProjectEntry(requireProject(projectId).path, payload);
  }

  function projectFileSearch(projectId, payload = {}) {
    return searchProjectFiles(requireProject(projectId).path, payload);
  }

  function projectFileReplace(projectId, payload = {}) {
    return replaceInProjectFiles(requireProject(projectId).path, payload);
  }

  function projectFileGitMarkers(projectId, relativePath = '') {
    return getProjectFileGitMarkers(requireProject(projectId).path, relativePath);
  }

  function projectFileGitHistory(projectId, params = {}) {
    return getProjectFileGitHistory(requireProject(projectId).path, params);
  }

  return {
    createConversation,
    renameConversation,
    createProject,
    updateProject,
    saveProjectProfile,
    projectFileTree,
    projectFileContent,
    projectFileReaderContent,
    projectFileSave,
    projectFileCreate,
    projectFileRename,
    projectFileMove,
    projectFileSearch,
    projectFileReplace,
    projectFileGitMarkers,
    projectFileGitHistory,
    safeProfile,
    projectAtDirectory,
  };
}
