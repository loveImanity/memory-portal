// Test-only raw /v4 transport. No production client, DSH, or sibling imports.
export function httpClient({endpoint, token, teamId, projectId, username}) {
  async function call(operation, input, signal) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        ...(token ? {authorization: 'Bearer ' + token} : {}),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        teamId,
        projectId,
        operation,
        input,
        ...(token ? {} : {username}),
      }),
      signal,
    });
    const body = await response.json();
    if (!response.ok || body.ok !== true) {
      const code = body.error?.code ?? 'internal_error';
      throw Object.assign(new Error(code), {code, status: response.status});
    }
    return body.result;
  }
  return {
    facts: signal => call('facts', {}, signal),
    status: (cardIds, signal) => call('status', {cardIds}, signal),
    search: (query, options = {}, signal) => call('search', {query, ...options}, signal),
    detail: (cardId, options = {}, signal) => call('detail', {cardId, ...options}, signal),
    execute: (command, signal) => call('execute', command, signal),
  };
}
