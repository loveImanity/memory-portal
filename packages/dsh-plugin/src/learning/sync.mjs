import {MemoryError} from '../domain.mjs';
import {
  BACKOFF_DELAYS_MS,
  buildAddCommand,
  buildCommandForReceiptItem,
  buildPostAddDiffCommands,
  classifyRemoteError,
  fetchFullRemoteDetail,
  isLocallyBlocked,
  mergeAndDiffCard,
  normalizeTarget,
  queueKeyFor,
  recordRemoteBlocked,
  targetIdentityMatches,
} from './reconcile.mjs';

function defaultClock() {
  return {
    now: Date.now,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
}

function combineSignals(...signals) {
  const active = signals.filter(Boolean);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

function stripInternalItem(item) {
  const out = {
    operationId: item.operationId,
    action: item.action,
    cardId: item.cardId,
    revision: item.revision,
    shareScope: item.shareScope,
    local: item.local,
    remote: item.remote,
  };
  if (item.entityId !== undefined) out.entityId = item.entityId;
  if (item.code !== undefined) out.code = item.code;
  return out;
}

function updateReceipt(ledger, operationId, remote, code) {
  if (!ledger || typeof ledger.updateRemoteReceipt !== 'function' || !operationId) return;
  try {
    ledger.updateRemoteReceipt(operationId, code === undefined ? {remote} : {remote, code});
  } catch {
    // Remote receipt updates must never fail or roll back local state.
  }
}

function itemActionPhase(action) {
  if (action === 'add') return 0;
  if (action === 'observe' || action === 'feedback') return 1;
  return 2;
}

/**
 * Write-triggered and read-triggered team sync coordinator with strictly
 * in-memory exponential backoff and generation fencing (`A -> B -> A` safe).
 */
export function createSync({clock = defaultClock(), resolveTarget, ledger, signal} = {}) {
  if (typeof resolveTarget !== 'function') {
    throw new TypeError('resolveTarget must be a function');
  }

  let epoch = 0;
  let closed = false;
  let closePromise = null;
  let epochController = new AbortController();
  const jobs = new Map();
  const exhaustedKeys = new Set();
  const activePromises = new Set();

  function markExhausted(queueKey) {
    if (exhaustedKeys.size >= 4096) {
      const oldest = exhaustedKeys.values().next().value;
      if (oldest !== undefined) exhaustedKeys.delete(oldest);
    }
    exhaustedKeys.add(queueKey);
  }

  function cancelJob(job) {
    if (!job) return;
    job.cancelled = true;
    if (job.timer !== null) {
      clock.clearTimeout(job.timer);
      job.timer = null;
    }
    if (jobs.get(job.queueKey) === job) {
      jobs.delete(job.queueKey);
    }
  }

  function cancelCardJobs(cardId) {
    for (const job of [...jobs.values()]) {
      if (job.cardIds.has(cardId)) cancelJob(job);
    }
  }

  function invalidate() {
    epoch += 1;
    const prev = epochController;
    epochController = new AbortController();
    prev.abort(new MemoryError('request_aborted'));
    for (const job of [...jobs.values()]) {
      cancelJob(job);
    }
    jobs.clear();
    exhaustedKeys.clear();
  }

  const onRuntimeAbort = () => {
    invalidate();
  };
  if (signal) {
    if (signal.aborted) {
      closed = true;
      epochController.abort(new MemoryError('request_aborted'));
    } else {
      signal.addEventListener('abort', onRuntimeAbort, {once: true});
    }
  }

  async function resolveCurrentTarget(grant) {
    let raw;
    try {
      const maybe = resolveTarget(grant);
      raw = maybe && typeof maybe.then === 'function' ? await maybe : maybe;
    } catch {
      return null;
    }
    return normalizeTarget(raw);
  }

  async function checkLive(jobEpoch, pinnedTarget, job, {grant, requireWritable = true, cardIds = []} = {}) {
    if (closed || epoch !== jobEpoch || job?.cancelled) return null;
    if (signal?.aborted || epochController.signal.aborted) return null;
    const current = await resolveCurrentTarget(job?.grant ?? grant);
    if (closed || epoch !== jobEpoch || job?.cancelled) return null;
    if (signal?.aborted || epochController.signal.aborted) return null;
    if (!current) return null;
    if (pinnedTarget && !targetIdentityMatches(pinnedTarget, current)) return null;
    if (requireWritable && (!current.contributeRemote || !current.writable)) return null;
    for (const cardId of cardIds) {
      if (isLocallyBlocked(ledger, cardId)) {
        cancelCardJobs(cardId);
        return null;
      }
    }
    return current;
  }

  function trackPromise(promise) {
    activePromises.add(promise);
    promise.finally(() => activePromises.delete(promise));
    return promise;
  }

  function scheduleNext(job) {
    if (closed || job.cancelled || epoch !== job.epoch) {
      cancelJob(job);
      return;
    }
    if (job.attempt >= BACKOFF_DELAYS_MS.length) {
      if (job.trackExhaustion) markExhausted(job.queueKey);
      cancelJob(job);
      return;
    }
    const delay = BACKOFF_DELAYS_MS[job.attempt];
    const jobEpoch = job.epoch;
    job.timer = clock.setTimeout(() => {
      job.timer = null;
      if (closed || job.cancelled || epoch !== jobEpoch || jobs.get(job.queueKey) !== job) {
        return undefined;
      }
      job.attempt += 1;
      const runSignal = epochController.signal;
      const task = (async () => {
        let result = {done: true};
        try {
          result = await job.execute(job, runSignal);
        } catch {
          result = {done: true};
        }
        if (closed || job.cancelled || epoch !== jobEpoch || jobs.get(job.queueKey) !== job) {
          return;
        }
        if (result?.done) {
          cancelJob(job);
        } else {
          scheduleNext(job);
        }
      })();
      trackPromise(task);
      return task;
    }, delay);
  }

  function enqueueJob({target, grant, jobKey, jobEpoch, cardIds, trackExhaustion = false, execute}) {
    if (closed || epoch !== jobEpoch) return false;
    const queueKey = queueKeyFor(target, jobKey);
    // Deduplicate without resetting consumed retry budget or pending delay.
    if (jobs.has(queueKey)) return false;
    if (trackExhaustion && exhaustedKeys.has(queueKey)) return false;
    const job = {
      queueKey,
      jobKey,
      epoch: jobEpoch,
      target,
      grant,
      cardIds: new Set(cardIds),
      trackExhaustion,
      attempt: 0,
      timer: null,
      cancelled: false,
      execute,
    };
    jobs.set(queueKey, job);
    scheduleNext(job);
    return true;
  }

  async function verifyLinkEndpoints(client, relation, workspaceId, runSignal, jobEpoch, pinnedTarget, job, grant) {
    const endpointIds = [relation.fromId, relation.toId];
    let statusRes;
    try {
      statusRes = await client.status(endpointIds, runSignal);
    } catch (error) {
      if (closed || epoch !== jobEpoch || job?.cancelled || epochController.signal.aborted) {
        return {state: 'aborted'};
      }
      const cls = classifyRemoteError(error);
      if (cls.kind === 'blocked') {
        return {state: 'blocked', code: 'blocked'};
      }
      return {state: cls.transient ? 'transient' : 'permanent', code: cls.code};
    }
    const current = await checkLive(jobEpoch, pinnedTarget, job, {grant, requireWritable: true, cardIds: endpointIds});
    if (!current) return {state: 'aborted'};

    const byId = new Map((statusRes?.items ?? []).map(item => [item.cardId, item]));
    for (const id of endpointIds) {
      const item = byId.get(id);
      if (!item) return {state: 'transient', code: 'invalid_response'};
      if (item.state === 'blocked') {
        recordRemoteBlocked(ledger, id, workspaceId, item);
        cancelCardJobs(id);
        return {state: 'blocked', code: 'blocked'};
      }
    }
    const missingIds = endpointIds.filter(id => byId.get(id)?.state === 'missing');
    if (missingIds.length > 0) {
      return {state: 'missing', missingIds};
    }
    return {state: 'ready', current};
  }

  function hasPendingAddJob(target, cardId) {
    for (const job of jobs.values()) {
      if (job.target.targetKey !== target.targetKey || job.target.actorId !== target.actorId) continue;
      if (job.isAddForCard === cardId) return true;
    }
    return false;
  }

  async function sendDiffCommands(commands, localCard, current, jobEpoch, job, runSignal) {
    let sawTransient = false;
    for (const cmd of commands) {
      const cardIds = cmd.action === 'link'
        ? [cmd.relation.fromId, cmd.relation.toId]
        : [cmd.cardId];
      const live = await checkLive(jobEpoch, job.target, job, {requireWritable: true, cardIds});
      if (!live) return {done: true};

      if (cmd.action === 'link') {
        const checkRes = await verifyLinkEndpoints(live.client, cmd.relation, localCard.workspaceId, runSignal, jobEpoch, job.target, job);
        if (checkRes.state === 'aborted') return {done: true};
        if (checkRes.state === 'blocked') {
          updateReceipt(ledger, cmd.operationId, 'failed', 'blocked');
          return {done: true};
        }
        if (checkRes.state === 'permanent') {
          updateReceipt(ledger, cmd.operationId, 'failed', checkRes.code);
          continue;
        }
        if (checkRes.state === 'transient') {
          sawTransient = true;
          continue;
        }
        if (checkRes.state === 'missing') {
          // Never upload an unread endpoint card just to complete a link.
          continue;
        }
      }

      const wireCmd = {
        operationId: cmd.operationId,
        action: cmd.action,
        cardId: cmd.cardId,
        ...(cmd.entityId !== undefined ? {entityId: cmd.entityId} : {}),
        payload: cmd.payload,
      };
      try {
        await live.client.execute(wireCmd, runSignal);
        if (closed || epoch !== jobEpoch || job.cancelled) return {done: true};
        updateReceipt(ledger, cmd.operationId, 'committed');
      } catch (error) {
        if (closed || epoch !== jobEpoch || job.cancelled || epochController.signal.aborted) {
          return {done: true};
        }
        const cls = classifyRemoteError(error);
        if (cls.kind === 'blocked') {
          if (cmd.action !== 'link') {
            recordRemoteBlocked(ledger, localCard.cardId, localCard.workspaceId);
            cancelCardJobs(localCard.cardId);
          }
          updateReceipt(ledger, cmd.operationId, 'failed', 'blocked');
          return {done: true};
        }
        if (cls.kind === 'permanent') {
          updateReceipt(ledger, cmd.operationId, 'failed', cls.code);
          continue;
        }
        updateReceipt(ledger, cmd.operationId, cls.unknown ? 'unknown' : 'pending', cls.code);
        sawTransient = true;
      }
    }
    return {done: !sawTransient};
  }

  function enqueueReconcileJob(target, grant, jobEpoch, cardId, workspaceId) {
    enqueueJob({
      target,
      grant,
      jobKey: `reconcile:${cardId}`,
      jobEpoch,
      cardIds: [cardId],
      trackExhaustion: true,
      async execute(job, runSignal) {
        const live = await checkLive(jobEpoch, target, job, {requireWritable: true, cardIds: [cardId]});
        if (!live) return {done: true};

        const localCard = ledger.card(cardId, {includeBlocked: true});
        if (!localCard || localCard.shareScope !== 'shareable' || isLocallyBlocked(ledger, cardId)) {
          return {done: true};
        }

        let statusRes;
        try {
          statusRes = await live.client.status([cardId], runSignal);
        } catch (error) {
          if (closed || epoch !== jobEpoch || job.cancelled || epochController.signal.aborted) {
            return {done: true};
          }
          const cls = classifyRemoteError(error);
          if (cls.kind === 'blocked') {
            recordRemoteBlocked(ledger, cardId, workspaceId ?? localCard.workspaceId);
            cancelCardJobs(cardId);
            return {done: true};
          }
          return {done: !cls.transient};
        }
        const afterStatus = await checkLive(jobEpoch, target, job, {requireWritable: true, cardIds: [cardId]});
        if (!afterStatus) return {done: true};

        const statusItem = (statusRes?.items ?? []).find(item => item.cardId === cardId);
        if (!statusItem) return {done: false};
        if (statusItem.state === 'blocked') {
          recordRemoteBlocked(ledger, cardId, workspaceId ?? localCard.workspaceId, statusItem);
          cancelCardJobs(cardId);
          return {done: true};
        }

        if (statusItem.state === 'missing') {
          const addCmd = buildAddCommand(ledger, localCard);
          const beforeAdd = await checkLive(jobEpoch, target, job, {requireWritable: true, cardIds: [cardId]});
          if (!beforeAdd) return {done: true};
          try {
            await beforeAdd.client.execute(addCmd, runSignal);
            if (closed || epoch !== jobEpoch || job.cancelled) return {done: true};
            updateReceipt(ledger, addCmd.operationId, 'committed');
          } catch (error) {
            if (closed || epoch !== jobEpoch || job.cancelled || epochController.signal.aborted) {
              return {done: true};
            }
            const cls = classifyRemoteError(error);
            if (cls.kind === 'blocked') {
              recordRemoteBlocked(ledger, cardId, localCard.workspaceId);
              cancelCardJobs(cardId);
              updateReceipt(ledger, addCmd.operationId, 'failed', 'blocked');
              return {done: true};
            }
            if (cls.kind === 'permanent') {
              updateReceipt(ledger, addCmd.operationId, 'failed', cls.code);
              return {done: true};
            }
            updateReceipt(ledger, addCmd.operationId, cls.unknown ? 'unknown' : 'pending', cls.code);
            return {done: false};
          }

          const afterAdd = await checkLive(jobEpoch, target, job, {requireWritable: true, cardIds: [cardId]});
          if (!afterAdd) return {done: true};
          const freshLocal = ledger.card(cardId, {includeBlocked: true});
          if (!freshLocal || isLocallyBlocked(ledger, cardId)) return {done: true};
          const postAddDiff = buildPostAddDiffCommands(ledger, freshLocal, addCmd);
          if (postAddDiff.length === 0) return {done: true};
          return sendDiffCommands(postAddDiff, freshLocal, afterAdd, jobEpoch, job, runSignal);
        }

        if (statusItem.state === 'visible') {
          let detailRes;
          try {
            detailRes = await fetchFullRemoteDetail(afterStatus.client, cardId, runSignal);
          } catch (error) {
            if (closed || epoch !== jobEpoch || job.cancelled || epochController.signal.aborted) {
              return {done: true};
            }
            const cls = classifyRemoteError(error);
            if (cls.kind === 'blocked') {
              recordRemoteBlocked(ledger, cardId, workspaceId ?? localCard.workspaceId, statusItem);
              cancelCardJobs(cardId);
              return {done: true};
            }
            return {done: !cls.transient};
          }
          const afterDetail = await checkLive(jobEpoch, target, job, {requireWritable: true, cardIds: [cardId]});
          if (!afterDetail) return {done: true};

          if (detailRes.state === 'blocked_or_gone') {
            recordRemoteBlocked(ledger, cardId, localCard.workspaceId, statusItem);
            cancelCardJobs(cardId);
            return {done: true};
          }
          if (detailRes.state === 'conflict') {
            return {done: true};
          }
          if (detailRes.state !== 'ok') {
            return {done: !detailRes.transient};
          }
          const freshLocal = ledger.card(cardId, {includeBlocked: true});
          if (!freshLocal || isLocallyBlocked(ledger, cardId)) return {done: true};
          const diff = mergeAndDiffCard(ledger, freshLocal, detailRes.card);
          if (diff.conflict || diff.diffCommands.length === 0) return {done: true};
          return sendDiffCommands(diff.diffCommands, freshLocal, afterDetail, jobEpoch, job, runSignal);
        }

        return {done: false};
      },
    });
  }

  function enqueueWriteRetry({target, grant, jobEpoch, command, relation, workspaceId, verifyCardIds = []}) {
    const cardIds = relation ? [relation.fromId, relation.toId] : [command.cardId];
    const queueKey = queueKeyFor(target, `op:${command.operationId}`);
    if (jobs.has(queueKey)) return;

    const job = {
      queueKey,
      jobKey: `op:${command.operationId}`,
      epoch: jobEpoch,
      target,
      grant,
      cardIds: new Set(cardIds),
      isAddForCard: command.action === 'add' ? command.cardId : null,
      attempt: 0,
      timer: null,
      cancelled: false,
      async execute(self, runSignal) {
        const live = await checkLive(jobEpoch, target, self, {requireWritable: true, cardIds});
        if (!live) return {done: true};

        if (command.action === 'link' && relation) {
          const checkRes = await verifyLinkEndpoints(live.client, relation, workspaceId, runSignal, jobEpoch, target, self);
          if (checkRes.state === 'aborted' || checkRes.state === 'blocked' || checkRes.state === 'permanent') {
            if (checkRes.state === 'blocked') updateReceipt(ledger, command.operationId, 'failed', 'blocked');
            if (checkRes.state === 'permanent') updateReceipt(ledger, command.operationId, 'failed', checkRes.code);
            return {done: true};
          }
          if (checkRes.state === 'transient') return {done: false};
          if (checkRes.state === 'missing') {
            // Wait if an endpoint's own add job from the same batch is still active; never upload unread cards.
            if (checkRes.missingIds.some(id => hasPendingAddJob(target, id))) {
              return {done: false};
            }
            updateReceipt(ledger, command.operationId, 'failed', 'not_found');
            return {done: true};
          }
        } else if (verifyCardIds.length > 0) {
          let statusRes;
          try {
            statusRes = await live.client.status(verifyCardIds, runSignal);
          } catch (error) {
            if (closed || epoch !== jobEpoch || self.cancelled || epochController.signal.aborted) {
              return {done: true};
            }
            const cls = classifyRemoteError(error);
            if (cls.kind === 'blocked') {
              recordRemoteBlocked(ledger, command.cardId, workspaceId);
              cancelCardJobs(command.cardId);
              updateReceipt(ledger, command.operationId, 'failed', 'blocked');
              return {done: true};
            }
            return {done: !cls.transient};
          }
          const afterStatus = await checkLive(jobEpoch, target, self, {requireWritable: true, cardIds});
          if (!afterStatus) return {done: true};
          const statusItem = (statusRes?.items ?? []).find(item => item.cardId === command.cardId);
          if (!statusItem) return {done: false};
          if (statusItem.state === 'blocked') {
            recordRemoteBlocked(ledger, command.cardId, workspaceId, statusItem);
            cancelCardJobs(command.cardId);
            updateReceipt(ledger, command.operationId, 'failed', 'blocked');
            return {done: true};
          }
          if (statusItem.state === 'missing') {
            if (hasPendingAddJob(target, command.cardId)) return {done: false};
            updateReceipt(ledger, command.operationId, 'failed', 'not_found');
            return {done: true};
          }
        }

        const beforeExec = await checkLive(jobEpoch, target, self, {requireWritable: true, cardIds});
        if (!beforeExec) return {done: true};
        try {
          await beforeExec.client.execute(command, runSignal);
          if (closed || epoch !== jobEpoch || self.cancelled) return {done: true};
          updateReceipt(ledger, command.operationId, 'committed');
          return {done: true};
        } catch (error) {
          if (closed || epoch !== jobEpoch || self.cancelled || epochController.signal.aborted) {
            return {done: true};
          }
          const cls = classifyRemoteError(error);
          if (cls.kind === 'blocked') {
            if (command.action !== 'link') {
              recordRemoteBlocked(ledger, command.cardId, workspaceId);
              cancelCardJobs(command.cardId);
            }
            updateReceipt(ledger, command.operationId, 'failed', 'blocked');
            return {done: true};
          }
          if (cls.kind === 'permanent') {
            updateReceipt(ledger, command.operationId, 'failed', cls.code);
            return {done: true};
          }
          updateReceipt(ledger, command.operationId, cls.unknown ? 'unknown' : 'pending', cls.code);
          return {done: false};
        }
      },
    };
    jobs.set(queueKey, job);
    scheduleNext(job);
  }

  async function afterCommit(receipt, grant) {
    if (!receipt || !Array.isArray(receipt.items)) return receipt;
    const resultItems = receipt.items.map(stripInternalItem);
    const jobEpoch = epoch;
    const runSignal = combineSignals(epochController.signal, grant?.signal);

    if (closed || signal?.aborted || grant?.signal?.aborted) {
      return {...receipt, items: resultItems};
    }

    const pinnedTarget = await resolveCurrentTarget(grant);
    if (closed || epoch !== jobEpoch || !pinnedTarget || !pinnedTarget.contributeRemote || !pinnedTarget.writable) {
      if (!closed && epoch === jobEpoch) {
        for (let i = 0; i < receipt.items.length; i++) {
          const rawItem = receipt.items[i];
          const outItem = resultItems[i];
          if (
            rawItem.local === 'not_applicable' &&
            rawItem.shareScope === 'shareable' &&
            rawItem.action !== 'link' &&
            rawItem.remote !== 'committed'
          ) {
            outItem.remote = 'failed';
            outItem.code = 'forbidden';
            updateReceipt(ledger, rawItem.operationId, 'failed', 'forbidden');
          }
        }
      }
      return {...receipt, items: resultItems};
    }

    const orderedIndices = receipt.items
      .map((item, index) => ({index, phase: itemActionPhase(item.action)}))
      .sort((a, b) => a.phase - b.phase || a.index - b.index)
      .map(entry => entry.index);

    const unconfirmedCards = new Set();
    const terminalCards = new Map();

    for (const idx of orderedIndices) {
      const rawItem = receipt.items[idx];
      const outItem = resultItems[idx];

      if (rawItem.shareScope !== 'shareable') {
        outItem.remote = 'not_applicable';
        delete outItem.code;
        continue;
      }
      if (receipt.replayed && rawItem.remote === 'committed') {
        continue;
      }

      const workspaceId = grant?.workspaceId ?? pinnedTarget.workspaceId;
      const built = buildCommandForReceiptItem(ledger, rawItem, workspaceId);
      if (built.skip === 'not_applicable') {
        outItem.remote = 'not_applicable';
        delete outItem.code;
        updateReceipt(ledger, rawItem.operationId, 'not_applicable');
        continue;
      }
      if (built.skip === 'blocked' || isLocallyBlocked(ledger, rawItem.cardId)) {
        outItem.remote = 'failed';
        outItem.code = 'blocked';
        updateReceipt(ledger, rawItem.operationId, 'failed', 'blocked');
        cancelCardJobs(rawItem.cardId);
        if (rawItem.action === 'add') terminalCards.set(rawItem.cardId, 'blocked');
        continue;
      }
      if (built.skip) {
        outItem.remote = 'failed';
        outItem.code = built.skip;
        updateReceipt(ledger, rawItem.operationId, 'failed', built.skip);
        continue;
      }

      const {command, relation} = built;
      const cardIds = relation ? [relation.fromId, relation.toId] : [command.cardId];

      const blockedTerminal = cardIds.find(id => terminalCards.has(id));
      if (blockedTerminal) {
        const code = terminalCards.get(blockedTerminal);
        outItem.remote = 'failed';
        outItem.code = code;
        updateReceipt(ledger, command.operationId, 'failed', code);
        continue;
      }

      const waitingForUnconfirmed = command.action !== 'add' && cardIds.some(id => unconfirmedCards.has(id));
      if (waitingForUnconfirmed) {
        outItem.remote = 'pending';
        delete outItem.code;
        updateReceipt(ledger, command.operationId, 'pending');
        enqueueWriteRetry({
          target: pinnedTarget,
          grant,
          jobEpoch,
          command,
          relation,
          workspaceId,
          verifyCardIds: command.action === 'link' ? cardIds : [command.cardId],
        });
        continue;
      }

      const live = await checkLive(jobEpoch, pinnedTarget, null, {grant, requireWritable: true, cardIds});
      if (!live) {
        if (closed || epoch !== jobEpoch || epochController.signal.aborted) break;
        if (isLocallyBlocked(ledger, command.cardId) || (relation && isLocallyBlocked(ledger, relation.toId))) {
          outItem.remote = 'failed';
          outItem.code = 'blocked';
          updateReceipt(ledger, command.operationId, 'failed', 'blocked');
        }
        continue;
      }

      if (command.action === 'link' && relation) {
        const checkRes = await verifyLinkEndpoints(live.client, relation, workspaceId, runSignal, jobEpoch, pinnedTarget, null, grant);
        if (checkRes.state === 'aborted') {
          if (closed || epoch !== jobEpoch || epochController.signal.aborted) break;
          continue;
        }
        if (checkRes.state === 'blocked') {
          outItem.remote = 'failed';
          outItem.code = 'blocked';
          updateReceipt(ledger, command.operationId, 'failed', 'blocked');
          continue;
        }
        if (checkRes.state === 'permanent') {
          outItem.remote = 'failed';
          outItem.code = checkRes.code;
          updateReceipt(ledger, command.operationId, 'failed', checkRes.code);
          continue;
        }
        if (checkRes.state === 'missing') {
          outItem.remote = 'failed';
          outItem.code = 'not_found';
          updateReceipt(ledger, command.operationId, 'failed', 'not_found');
          continue;
        }
        if (checkRes.state === 'transient') {
          outItem.remote = 'pending';
          outItem.code = checkRes.code;
          updateReceipt(ledger, command.operationId, 'pending', checkRes.code);
          enqueueWriteRetry({
            target: pinnedTarget,
            grant,
            jobEpoch,
            command,
            relation,
            workspaceId,
            verifyCardIds: cardIds,
          });
          continue;
        }
      }

      try {
        await live.client.execute(command, runSignal);
        if (closed || epoch !== jobEpoch || epochController.signal.aborted) break;
        outItem.remote = 'committed';
        delete outItem.code;
        updateReceipt(ledger, command.operationId, 'committed');
      } catch (error) {
        if (closed || epoch !== jobEpoch || epochController.signal.aborted) break;
        const cls = classifyRemoteError(error);
        if (cls.kind === 'blocked') {
          if (command.action !== 'link') {
            recordRemoteBlocked(ledger, command.cardId, workspaceId);
            cancelCardJobs(command.cardId);
          }
          if (command.action === 'add') terminalCards.set(command.cardId, 'blocked');
          outItem.remote = 'failed';
          outItem.code = 'blocked';
          updateReceipt(ledger, command.operationId, 'failed', 'blocked');
          continue;
        }
        if (cls.kind === 'permanent') {
          if (command.action === 'add') terminalCards.set(command.cardId, cls.code);
          outItem.remote = 'failed';
          outItem.code = cls.code;
          updateReceipt(ledger, command.operationId, 'failed', cls.code);
          continue;
        }
        if (command.action === 'add') unconfirmedCards.add(command.cardId);
        const nextRemote = cls.unknown ? 'unknown' : 'pending';
        outItem.remote = nextRemote;
        outItem.code = cls.code;
        updateReceipt(ledger, command.operationId, nextRemote, cls.code);
        if (!grant?.signal?.aborted) {
          enqueueWriteRetry({
            target: pinnedTarget,
            grant,
            jobEpoch,
            command,
            relation,
            workspaceId,
          });
        }
      }
    }

    return {...receipt, items: resultItems};
  }

  async function reconcile(local, grant) {
    if (!local || typeof local !== 'object') return null;
    if (local.shareScope === 'personal') return local;
    if (isLocallyBlocked(ledger, local.cardId)) return null;
    if (closed || signal?.aborted || grant?.signal?.aborted) return local;

    const jobEpoch = epoch;
    const runSignal = combineSignals(epochController.signal, grant?.signal);
    const pinnedTarget = await resolveCurrentTarget(grant);
    if (closed || epoch !== jobEpoch || !pinnedTarget) return local;

    // Even when contributeRemote === false, still verify remote blocking status on bound team.
    let statusRes;
    try {
      statusRes = await pinnedTarget.client.status([local.cardId], runSignal);
    } catch (error) {
      if (closed || epoch !== jobEpoch || epochController.signal.aborted || grant?.signal?.aborted) {
        return local;
      }
      const cls = classifyRemoteError(error);
      if (cls.kind === 'blocked') {
        recordRemoteBlocked(ledger, local.cardId, local.workspaceId);
        cancelCardJobs(local.cardId);
        return null;
      }
      if (cls.transient) {
        const afterErr = await checkLive(jobEpoch, pinnedTarget, null, {grant, requireWritable: true, cardIds: [local.cardId]});
        if (afterErr) {
          enqueueReconcileJob(pinnedTarget, grant, jobEpoch, local.cardId, local.workspaceId);
        } else if (isLocallyBlocked(ledger, local.cardId)) {
          return null;
        }
      }
      return {...local, syncState: 'unverified', syncCode: cls.code};
    }

    const afterStatus = await checkLive(jobEpoch, pinnedTarget, null, {grant, requireWritable: false, cardIds: [local.cardId]});
    if (!afterStatus) {
      return isLocallyBlocked(ledger, local.cardId) ? null : local;
    }

    const statusItem = (statusRes?.items ?? []).find(item => item.cardId === local.cardId);
    if (!statusItem) return {...local, syncState: 'unverified', syncCode: 'invalid_response'};

    if (statusItem.state === 'blocked') {
      recordRemoteBlocked(ledger, local.cardId, local.workspaceId, statusItem);
      cancelCardJobs(local.cardId);
      return null;
    }

    if (statusItem.state === 'missing') {
      if (afterStatus.contributeRemote && afterStatus.writable && !isLocallyBlocked(ledger, local.cardId)) {
        enqueueReconcileJob(pinnedTarget, grant, jobEpoch, local.cardId, local.workspaceId);
      }
      return local;
    }

    if (statusItem.state === 'visible') {
      let detailRes;
      try {
        detailRes = await fetchFullRemoteDetail(afterStatus.client, local.cardId, runSignal);
      } catch (error) {
        if (closed || epoch !== jobEpoch || epochController.signal.aborted || grant?.signal?.aborted) {
          return local;
        }
        const cls = classifyRemoteError(error);
        if (cls.kind === 'blocked') {
          recordRemoteBlocked(ledger, local.cardId, local.workspaceId, statusItem);
          cancelCardJobs(local.cardId);
          return null;
        }
        if (cls.transient) {
          const afterErr = await checkLive(jobEpoch, pinnedTarget, null, {grant, requireWritable: true, cardIds: [local.cardId]});
          if (afterErr) {
            enqueueReconcileJob(pinnedTarget, grant, jobEpoch, local.cardId, local.workspaceId);
          } else if (isLocallyBlocked(ledger, local.cardId)) {
            return null;
          }
        }
        return {...local, syncState: 'unverified', syncCode: cls.code};
      }

      const afterDetail = await checkLive(jobEpoch, pinnedTarget, null, {grant, requireWritable: false, cardIds: [local.cardId]});
      if (!afterDetail) {
        return isLocallyBlocked(ledger, local.cardId) ? null : local;
      }

      if (detailRes.state === 'blocked_or_gone') {
        recordRemoteBlocked(ledger, local.cardId, local.workspaceId, statusItem);
        cancelCardJobs(local.cardId);
        return null;
      }
      if (detailRes.state === 'conflict') {
        cancelCardJobs(local.cardId);
        return {...local, syncState: 'conflict', syncCode: detailRes.code};
      }
      if (detailRes.state !== 'ok') {
        if (detailRes.transient && afterDetail.contributeRemote && afterDetail.writable) {
          enqueueReconcileJob(pinnedTarget, grant, jobEpoch, local.cardId, local.workspaceId);
        }
        return {...local, syncState: 'unverified', syncCode: detailRes.code};
      }

      const mergedRes = mergeAndDiffCard(ledger, local, detailRes.card);
      if (mergedRes.conflict) {
        cancelCardJobs(local.cardId);
        return {...local, syncState: 'conflict', syncCode: mergedRes.code};
      }
      if (mergedRes.diffCommands.length > 0 && afterDetail.contributeRemote && afterDetail.writable && !isLocallyBlocked(ledger, local.cardId)) {
        enqueueReconcileJob(pinnedTarget, grant, jobEpoch, local.cardId, local.workspaceId);
      }
      return mergedRes.merged;
    }

    return local;
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    if (signal) signal.removeEventListener('abort', onRuntimeAbort);
    invalidate();
    closePromise = Promise.allSettled([...activePromises]).then(() => undefined);
    return closePromise;
  }

  return {
    afterCommit,
    reconcile,
    invalidate,
    close,
  };
}
