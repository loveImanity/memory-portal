import {check, digest} from './domain.mjs';
import {TeamClient} from './team-client.mjs';
import {normalizeTeamEndpoint} from './team-credentials.mjs';
import {DEFAULT_TEAM_ID, wireProjectId, workspaceSettings} from './workspace-config.mjs';

export function teamBindingFor(config, workspaceId, expected) {
  const workspace = config.lookupWorkspace?.(workspaceId);
  const {projectId: name} = workspaceSettings(config.workspaces, workspaceId);
  check(
    config.teamEndpoint && workspace?.id === workspaceId && name,
    expected ? 'binding_changed' : 'unbound_team',
  );
  const endpoint = normalizeTeamEndpoint(config.teamEndpoint);
  const teamId = DEFAULT_TEAM_ID;
  const projectId = wireProjectId(name);
  const bindingFingerprint = digest(['team', workspaceId, endpoint, teamId, projectId]);
  check(expected === undefined || bindingFingerprint === expected, 'binding_changed');
  return {mapping: {endpoint, teamId, projectId}, bindingFingerprint};
}

export function teamClientFor(config, mapping, {beforeExecute, assertActor, authorizeAccess} = {}) {
  check(config.teamCredentials, 'team_credentials_unavailable');
  return new TeamClient({
    ...mapping,
    assertActor,
    username: config.username,
    token: signal => config.teamCredentials.existing(mapping.endpoint, {
      signal,
      ...(authorizeAccess ? {authorize: () => authorizeAccess(signal)} : {}),
    }),
    ...(beforeExecute ? {
      fetch: async (url, options) => {
        await beforeExecute(options.signal);
        options.signal?.throwIfAborted();
        return globalThis.fetch(url, options);
      },
    } : {}),
  });
}

export function resolveSyncTarget(
  config,
  workspaceId,
  {generation, bindingFingerprint, teamFactory = (mapping, options) => teamClientFor(config, mapping, options), actorId = null, writable = true, beforeExecute, assertActor, authorizeAccess} = {},
) {
  if (!config?.teamEndpoint || !workspaceId || !config?.teamCredentials) return null;
  let binding;
  try {
    binding = teamBindingFor(config, workspaceId, bindingFingerprint);
  } catch {
    return null;
  }
  const {mapping, bindingFingerprint: resolvedFingerprint} = binding;
  const client = teamFactory(mapping, {readOnly: true, beforeExecute, assertActor, authorizeAccess});
  const {contributeRemote} = workspaceSettings(config.workspaces, workspaceId);
  return {
    client,
    endpoint: mapping.endpoint,
    teamId: mapping.teamId,
    projectId: mapping.projectId,
    workspaceId,
    actorId,
    targetKey: digest([mapping.endpoint, mapping.teamId, mapping.projectId]),
    bindingFingerprint: resolvedFingerprint,
    generation: generation ?? resolvedFingerprint,
    contributeRemote,
    writable: writable === true && config.writeEnabled !== false,
  };
}
