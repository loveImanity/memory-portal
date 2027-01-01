export function registryFor(list) {
  return {list, archivedSessionIds: [],
    get(id) { return this.list().find(row => row.id === id); },
    resolveBySession(id) { return this.list().find(row => row.sessionIds?.includes(id)); },
  };
}
