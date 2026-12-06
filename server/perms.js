'use strict';
/* 能力表：服务端唯一事实源。
   前端只通过 /api/me 拿到 caps 列表用于显隐，真正的拒绝都在这里。 */

const CAPS = {
  root: ['*'],
  admin: [
    'member.view', 'member.approve', 'member.manage',
    'config.model.view', 'config.model.edit',
    'config.system.view', 'config.system.edit',
    'backup.run', 'backup.restore', 'backup.verify', 'backup.vacuum',
    'data.reimport', 'data.export',
    'file.upload', 'file.rename', 'file.move', 'file.reuse', 'file.download',
    'file.delete.own', 'file.delete.any', 'file.restore.own', 'file.restore.any', 'file.purge',
    'node.edit', 'node.rollback', 'node.delete.own', 'node.delete.any',
    'project.create', 'project.rename', 'project.delete',
    'audit.view', 'audit.view.own',
    'trash.view.own', 'trash.view.any',
  ],
  editor: [
    'member.view', 'member.message',
    'file.upload', 'file.rename', 'file.move', 'file.reuse', 'file.download',
    'file.delete.own', 'file.restore.own',
    'node.edit', 'node.rollback', 'node.delete.own',
    'project.create', 'project.rename',
    'data.export', 'audit.view.own', 'trash.view.own',
  ],
  viewer: ['member.view', 'member.message', 'file.download', 'data.export', 'audit.view.own'],
};

function isRoot(u) { return !!(u && Number(u.is_root) === 1); }

/* 展开某个用户的能力集合；root 给 '*' */
function capsOf(u) {
  if (!u) return [];
  if (isRoot(u)) return ['*'];
  return (CAPS[u.role] || []).slice();
}

/* 判断是否有能力。ctx.owner 用于 own/any 这类双档能力。 */
function can(u, cap, ctx) {
  if (!u) return false;
  if (isRoot(u)) return true;
  const list = CAPS[u.role] || [];
  if (list.indexOf('*') >= 0) return true;
  if (list.indexOf(cap) >= 0) return true;
  // xxx.own：要求是本人
  if (cap.endsWith('.own')) {
    const base = cap.slice(0, -4);
    const both = base + '.own';
    if (list.indexOf(both) >= 0) return !!ctx && ctx.owner != null && String(ctx.owner) === String(u.id);
  }
  return false;
}

/* 删除类判定：管理员全量，其他人只能删自己建的 */
function canDeleteOwn(u, ownerId) {
  if (!u) return false;
  if (isRoot(u) || u.role === 'admin') return true;
  if (!ownerId) return false;
  return String(ownerId) === String(u.id);
}

module.exports = { CAPS, isRoot, capsOf, can, canDeleteOwn };
