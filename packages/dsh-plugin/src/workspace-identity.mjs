// Native IDs are opaque. Never infer ownership from cwd, title or environment.
export const isWorkspaceId = id => typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/u.test(id) && !Object.hasOwn(Object.prototype,id) && id !== 'prototype';

export function workspaceById(registry, id) {
  if (!isWorkspaceId(id)) return;
  const row = registry?.get?.(id);
  if (row?.id === id && registry.list().filter(item => item.id === id).length === 1) return row;
}

export function workspaceForSession(registry, sessionId) {
  if (!sessionId || registry?.archivedSessionIds?.includes(sessionId)) return;
  const owner = registry?.resolveBySession?.(sessionId);
  const row = workspaceById(registry, owner?.id);
  if (!row?.sessionIds?.includes(sessionId)) return;
  const claims = registry.list().filter(item => item.sessionIds?.includes(sessionId));
  if (claims.length === 1 && claims[0].id === row.id) return row;
}
