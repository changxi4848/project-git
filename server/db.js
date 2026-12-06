'use strict';
/* 团队版 · 数据库层（Node 内置 node:sqlite，零外部依赖）
   v2：节点/关系拆表（支持按条写入、版本号、审计），保留项目与资源表。
*/
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const SERVER_ROOT = path.resolve(__dirname);
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
const DATA_DIR = process.env.PG_DATA_DIR ? path.resolve(process.env.PG_DATA_DIR) : path.join(SERVER_ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'app.db');
const LEGACY_STATE = path.join(REPO_ROOT, 'data', 'state.json');
const LEGACY_RES = path.join(REPO_ROOT, 'data', 'resources.json');

function migrateNodeOwners(db) {
  const cols = db.prepare('PRAGMA table_info(nodes)').all().map((c) => c.name);
  if (cols.indexOf('created_by') < 0) db.exec('ALTER TABLE nodes ADD COLUMN created_by TEXT');
  if (cols.indexOf('created_by_name') < 0) db.exec('ALTER TABLE nodes ADD COLUMN created_by_name TEXT');
}

function open() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(DB_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL DEFAULT 'read',
      expires_at TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS skill_tasks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      agent TEXT,
      project_id TEXT,
      manifest_json TEXT NOT NULL,
      uploaded_json TEXT,
      status TEXT NOT NULL,
      message TEXT,
      plan_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT,
      updated_by TEXT,
      created_by TEXT,
      created_by_name TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_nodes_project ON nodes(project_id);
    CREATE TABLE IF NOT EXISTS edges (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_edges_project ON edges(project_id);
    CREATE TABLE IF NOT EXISTS resources (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS refs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT NOT NULL,
      resource_id TEXT NOT NULL, json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','editor','viewer')),
      pass_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS read_state (
      user_id TEXT NOT NULL, node_id TEXT NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY (user_id, node_id)
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL, user_id TEXT, user_name TEXT,
      action TEXT NOT NULL, project_id TEXT, node_id TEXT,
      before_json TEXT, after_json TEXT
    );

    /* ---------- AI 上下文（服务端唯一会话写入口） ---------- */
    CREATE TABLE IF NOT EXISTS ai_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS ai_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
      kind TEXT NOT NULL DEFAULT 'message',
      content TEXT,
      refs_json TEXT,
      citations_json TEXT,
      meta_json TEXT,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      surface_op TEXT NOT NULL DEFAULT 'append',
      shadowed_range TEXT,
      summary_id TEXT,
      request_id TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(session_id, seq)
    );
    CREATE TABLE IF NOT EXISTS ai_summaries (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      from_seq INTEGER NOT NULL,
      to_seq INTEGER NOT NULL,
      content TEXT NOT NULL,
      refs_json TEXT,
      method TEXT,
      source_tokens INTEGER NOT NULL DEFAULT 0,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(session_id, from_seq, to_seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_messages_request ON ai_messages(session_id, request_id) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_ai_messages_seq ON ai_messages(session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_ai_summaries_to ON ai_summaries(session_id, to_seq);
  `);
  const projCols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
  if (projCols.indexOf('description') < 0) db.exec('ALTER TABLE projects ADD COLUMN description TEXT');
  if (typeof migrateNodeOwners === 'function') migrateNodeOwners(db);
  return db;
}

/* 把旧的「每项目一段 JSON」导入成节点/关系表（幂等） */
function importLegacy(db) {
  const out = { projects: 0, nodes: 0, edges: 0, resources: 0, refs: 0, skipped: 0 };
  const hasNodes = db.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
  if (hasNodes > 0) { out.skipped = 1; return out; }
  if (!fs.existsSync(LEGACY_STATE)) return out;

  const st = JSON.parse(fs.readFileSync(LEGACY_STATE, 'utf8'));
  const now = new Date().toISOString();
  const insP = db.prepare('INSERT OR REPLACE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
  const insN = db.prepare('INSERT OR REPLACE INTO nodes (id, project_id, json, version, updated_at, updated_by) VALUES (?, ?, ?, 1, ?, ?)');
  const insE = db.prepare('INSERT OR REPLACE INTO edges (id, project_id, from_id, to_id, json) VALUES (?, ?, ?, ?, ?)');

  (st.projects || []).forEach((p) => {
    insP.run(p.id, p.name, now, now);
    out.projects++;
  });

  (st.nodes || []).forEach((n) => {
    if (n.status === 'deleted') return;
    insN.run(n.id, n.project, JSON.stringify(n), now, 'import');
    out.nodes++;
  });

  (st.edges || []).forEach((e, i) => {
    const proj = (st.nodes || []).find((n) => n.id === e.from);
    if (!proj) return;
    insE.run('e_' + i + '_' + e.from + '_' + e.to, proj.project, e.from, e.to, JSON.stringify(e));
    out.edges++;
  });

  if (fs.existsSync(LEGACY_RES)) {
    const res = JSON.parse(fs.readFileSync(LEGACY_RES, 'utf8'));
    const insR = db.prepare('INSERT OR REPLACE INTO resources (id, project_id, json) VALUES (?, ?, ?)');
    (res.items || []).forEach((r) => { insR.run(r.id, r.project, JSON.stringify(r)); out.resources++; });
    const insF = db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)');
    (res.refs || []).forEach((r) => { insF.run(r.id, r.projectId, r.nodeId, r.resourceId, JSON.stringify(r)); out.refs++; });
  }
  return out;
}

function loadState(db, userId) {
  const projects = db.prepare('SELECT id, name FROM projects ORDER BY rowid').all();
  // 老数据里 updated_by 存的是用户 id，这里统一换成显示名
  const nameOf = new Map(db.prepare('SELECT id, name FROM users').all().map((u) => [u.id, u.name]));
  const nodes = db.prepare('SELECT json, version, updated_at, updated_by, created_by, created_by_name FROM nodes').all().map((r) => {
    const n = JSON.parse(r.json);
    n._version = r.version;
    n._updatedAt = r.updated_at;
    n._updatedBy = nameOf.get(r.updated_by) || r.updated_by;
    n._createdBy = r.created_by || null;
    n._createdByName = r.created_by_name || null;
    return n;
  });
  if (userId) {
    const seen = new Map(db.prepare('SELECT node_id, version FROM read_state WHERE user_id = ?').all(userId)
      .map((r) => [r.node_id, r.version]));
    nodes.forEach((n) => {
      const rv = seen.get(n.id) || 0;
      n._readVersion = rv;
      n._unread = Number(n._version || 1) > rv;
    });
  }
  const edges = db.prepare('SELECT json FROM edges').all().map((r) => JSON.parse(r.json));
  return { projects, nodes, edges };
}

/* ---------- 节点写操作（带版本号） ---------- */
function getNode(db, id) {
  const row = db.prepare('SELECT id, project_id, json, version, updated_by, created_by, created_by_name FROM nodes WHERE id = ?').get(id);
  if (!row) return null;
  return Object.assign(JSON.parse(row.json), {
    _version: row.version, _project: row.project_id,
    _updatedBy: row.updated_by || null,
    _createdBy: row.created_by || null,
    _createdByName: row.created_by_name || null,
  });
}

function upsertNode(db, node, user) {
  const now = new Date().toISOString();
  const exists = getNode(db, node.id);
  const version = exists ? exists._version + 1 : 1;
  const payload = Object.assign({}, node);
  delete payload._version; delete payload._project;
  const cols = db.prepare('PRAGMA table_info(nodes)').all().map((c) => c.name);
  if (cols.indexOf('created_by') < 0) {
    db.exec('ALTER TABLE nodes ADD COLUMN created_by TEXT');
    db.exec('ALTER TABLE nodes ADD COLUMN created_by_name TEXT');
  }
  db.prepare('INSERT OR REPLACE INTO nodes (id, project_id, json, version, updated_at, updated_by, created_by, created_by_name) VALUES (?, ?, ?, ?, ?, ?, COALESCE((SELECT created_by FROM nodes WHERE id = ?), ?), COALESCE((SELECT created_by_name FROM nodes WHERE id = ?), ?))')
    .run(node.id, node.project, JSON.stringify(payload), version, now, user ? (user.name || user.email) : null,
      node.id, user ? user.id : null, node.id, user ? (user.name || user.email) : null);
  if (user && user.id) markRead(db, user.id, node.id, version);
  return version;
}

function deleteNode(db, id) {
  db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
  db.prepare('DELETE FROM edges WHERE from_id = ? OR to_id = ?').run(id, id);
}

function markRead(db, userId, nodeId, version) {
  db.prepare('INSERT OR REPLACE INTO read_state (user_id, node_id, version, at) VALUES (?, ?, ?, ?)')
    .run(userId, nodeId, Number(version) || 1, new Date().toISOString());
}

function unreadCount(db, userId, projectId) {
  const rows = projectId
    ? db.prepare('SELECT n.id, n.version, r.version AS seen FROM nodes n LEFT JOIN read_state r ON r.node_id = n.id AND r.user_id = ? WHERE n.project_id = ?').all(userId, projectId)
    : db.prepare('SELECT n.id, n.version, r.version AS seen FROM nodes n LEFT JOIN read_state r ON r.node_id = n.id AND r.user_id = ?').all(userId);
  return rows.filter((x) => Number(x.version) > Number(x.seen || 0)).length;
}

function listAudit(db, projectId, limit) {
  const rows = projectId
    ? db.prepare('SELECT * FROM audit WHERE project_id = ? ORDER BY id DESC LIMIT ?').all(projectId, limit || 100)
    : db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit || 100);
  return rows;
}
function getAudit(db, id) {
  return db.prepare('SELECT * FROM audit WHERE id = ?').get(id) || null;
}

function writeAudit(db, { user, action, projectId, nodeId, before, after }) {
  db.prepare('INSERT INTO audit (at, user_id, user_name, action, project_id, node_id, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), user ? user.id : null, user ? user.name : null,
      action, projectId || null, nodeId || null,
      before ? JSON.stringify(before).slice(0, 4000) : null,
      after ? JSON.stringify(after).slice(0, 4000) : null);
}

function listResources(db, projectId) {
  const rows = projectId
    ? db.prepare('SELECT json FROM resources WHERE project_id = ?').all(projectId)
    : db.prepare('SELECT json FROM resources').all();
  return rows.map((r) => JSON.parse(r.json));
}
function listRefs(db, projectId) {
  const rows = projectId
    ? db.prepare('SELECT json FROM refs WHERE project_id = ?').all(projectId)
    : db.prepare('SELECT json FROM refs').all();
  return rows.map((r) => JSON.parse(r.json));
}

module.exports = {
  open, importLegacy, loadState, getNode, upsertNode, deleteNode,
  listAudit, getAudit, writeAudit, listResources, listRefs, markRead, unreadCount,
  DB_FILE, DATA_DIR, REPO_ROOT,
};
