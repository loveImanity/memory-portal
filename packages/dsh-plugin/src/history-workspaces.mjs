import {isWorkspaceId} from './workspace-identity.mjs';
import {isPromise} from 'node:util/types';
import {check, object} from './domain.mjs';
import {listConfiguredWorkspaces} from './workspace-config.mjs';

// DSH 0.4 RC2 session format.
const FORMAT = 4;
const MAX_CATALOG_BYTES = 256 * 1024 - 1024;
const MAX_CATALOG_SESSIONS = 65_536;
const ID = /^[\w.-]{1,128}$/u;
export const uint = n => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
export const identifier = value => typeof value === 'string' && ID.test(value) && value !== '.' && value !== '..';
export const currentFormat = snapshot => snapshot.formatStatus === undefined || snapshot.formatStatus === 'current';
export function rootHeader(header, sessionId) {
  return object(header) && header.version === FORMAT && header.id === sessionId && uint(header.createdAt) &&
    header.isSeeded === false && header.parentSession === undefined && header.origin === undefined &&
    (header.delegationDepth === undefined || header.delegationDepth === 0) && header.imported !== true;
}

/** Discovery only admits native persistence metadata. This is a Host-owned capability, not an RPC interface. */
export function createOwnerWorkspaceDiscovery({workspaceRegistry, workspaces,
    listSnapshots, isLocalOwner, registeredOnly=false}) {
  function authorize() {
    let allowed;
    try {
      allowed = isLocalOwner?.();
      // An async authorizer is never a grant, even if it resolves to true.
      if (isPromise(allowed)) void Promise.prototype.then.call(allowed, undefined, () => {});
    } catch { /* refuse an unavailable Host authorization */ }
    check(allowed === true, 'history_owner_required');
  }

  function registryView() {
    let registry, archivedIds;
    try {
      registry = workspaceRegistry?.list();
      archivedIds = workspaceRegistry?.archivedSessionIds;
    } catch { /* missing or unreachable registry */ }
    check(Array.isArray(registry) && Array.isArray(archivedIds) && archivedIds.every(identifier), 'history_workspace_unavailable');
    const archived = new Set(archivedIds);
    const nativeCounts = new Map(), claims = new Map(), configCounts = new Map();
    for (const row of registry) {
      check(Array.isArray(row?.sessionIds), 'history_workspace_unavailable');
      const nativeId = row.id;
      nativeCounts.set(nativeId, (nativeCounts.get(nativeId) ?? 0) + 1);
      check(isWorkspaceId(nativeId),'history_workspace_unavailable');
      for (const id of row.sessionIds) {
        const claim = claims.get(id);
        claims.set(id, {nativeId, count:(claim?.count ?? 0) + 1});
      }
    }
    for (const value of Object.values(workspaces ?? {})) {
      const nativeId = value?.nativeWorkspaceId;
      configCounts.set(nativeId, (configCounts.get(nativeId) ?? 0) + 1);
    }
    const registered=registeredOnly?listConfiguredWorkspaces({list:()=>registry}):[];
    return {nativeCounts, claims, configCounts, archived, registered:new Map(registered.map(row=>[row.storageId,row]))};
  }

  function scope(registry, nativeId) {
    if (registry.nativeCounts.get(nativeId)!==1 || (registeredOnly && !registry.registered.has(nativeId))) return;
    const configured = object(workspaces) && Object.hasOwn(workspaces, nativeId);
    const configCount = registry.configCounts.get(nativeId) ?? 0;
    if (configured ? configCount !== 1 || workspaces[nativeId]?.nativeWorkspaceId !== nativeId : configCount !== 0) return undefined;
    return {nativeId, configured};
  }

  function registryMember(registry, grant, id) {
    if (registry.archived.has(id)) return false;
    const claim = registry.claims.get(id);
    return claim?.count === 1 && claim.nativeId === grant.nativeId;
  }

  async function catalog(signal) {
    authorize();
    const snapshots = await listSnapshots(signal);
    signal?.throwIfAborted();
    authorize();
    check(Array.isArray(snapshots), 'history_storage_unavailable');
    check(snapshots.length <= MAX_CATALOG_SESSIONS, 'history_catalog_too_large');
    const registry = registryView();
    const counts = new Map();
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id;
      if (identifier(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const groups = new Map();
    for (const snapshot of snapshots) {
      const header = snapshot?.header, id = header?.id;
      if (counts.get(id) !== 1 || !currentFormat(snapshot) || !rootHeader(header, id)) continue;
      const key = registry.claims.get(id)?.nativeId;
      if (!key) continue;
      let group = groups.get(key);
      if (!group) {
        const binding = scope(registry, key);
        if (!binding) continue;
        group = {workspaceId:key, registry, ...binding, createdAt:new Map()};
        groups.set(key, group);
      }
      if (registryMember(registry, group, id)) group.createdAt.set(id, header.createdAt);
    }
    for (const [key, grant] of groups) {
      if (!grant.createdAt.size) groups.delete(key);
      else grant.ids = [...grant.createdAt.keys()].sort(); // persistence list has no ordering contract
    }
    signal?.throwIfAborted();
    authorize();
    return groups;
  }

  async function bind(key, signal) {
    authorize();
    check(identifier(key), 'history_workspace_unavailable');
    const grant = (await catalog(signal)).get(key);
    signal?.throwIfAborted();
    authorize();
    check(grant, 'history_workspace_unavailable');
    return {...refresh(grant), discovery:api};
  }

  function sameScope(grant, registry) {
    const latest = scope(registry, grant.workspaceId);
    return latest && latest.nativeId === grant.nativeId && latest.configured === grant.configured;
  }

  function refresh(grant) {
    authorize();
    const registry = registryView();
    check(sameScope(grant, registry), 'history_workspace_unavailable');
    return {...grant, registry};
  }

  function visible(grant, registry) {
    return grant.ids.some(id => registryMember(registry, grant, id));
  }

  function resolvedWorkspace(grant) {
    const latest = refresh(grant);
    check(visible(grant, latest.registry), 'history_workspace_unavailable');
    return {key:grant.workspaceId};
  }

  function member(grant, id) {
    return grant.createdAt.has(id) && registryMember(grant.registry, grant, id);
  }

  function matchesHeader(grant, header) {
    return grant.createdAt.get(header.id) === header.createdAt;
  }

  async function listWorkspaces(signal) {
    const groups = await catalog(signal);
    signal?.throwIfAborted();
    authorize();
    const registry = registryView();
    const workspaces = [];
    let bytes = Buffer.byteLength('{"workspaces":[]}');
    // Registered workspaces have a stable picker even before their first eligible turn.
    // Empty rows grant no history access: bind() still requires live eligible members.
    const keys = registeredOnly ? registry.registered.keys() : [...groups.keys()].sort();
    for (const key of keys) {
      const grant = groups.get(key), row = registry.registered.get(key);
      const available = !!grant && sameScope(grant, registry) && visible(grant, registry);
      if (!available && !row) continue;
      const item = row ? {key, title:row.title, empty:!available} : {key};
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      check(bytes <= MAX_CATALOG_BYTES, 'history_catalog_too_large');
      workspaces.push(item);
    }
    return {workspaces};
  }

  const api = {bind, refresh, member, matchesHeader, listWorkspaces, resolvedWorkspace};
  return api;
}
