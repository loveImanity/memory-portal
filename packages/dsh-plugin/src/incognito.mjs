export const privateHeader = header => header?.agentPreset === 'memory-portal-incognito';

// A delegated session may carry no preset of its own. Never infer permission
// to learn from a missing ancestor or a malformed parent chain.
export async function isIncognito(header, readHeader) {
  const seen = new Set();
  while (header) {
    if (privateHeader(header)) return true;
    const parent = header.parentSession;
    if (!parent) return false;
    if (seen.has(parent) || seen.size >= 64) return true;
    seen.add(parent);
    try { header = await readHeader(parent); } catch { return true; }
  }
  return true;
}

export function readOnlyAgent(ctx, agent) {
  const get = key => typeof ctx.get === 'function' ? ctx.get(key, false) : ctx[key];
  return isIncognito(agent.session?.header, async id =>
    get('sessions')?.get(id)?.header ?? (await get('sessionPersistence')?.stat(id))?.header);
}
