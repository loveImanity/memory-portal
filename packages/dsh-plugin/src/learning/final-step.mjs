// Select before text extraction: a new step can have no assistant/message at
// all, and a tool-only or hidden message must not revive an earlier draft.
// Older logs without step/start retain at most their last assistant event.
export function finalAssistantSeqs(events) {
  const selected = new Set();
  let turn, step, reply;
  for (const event of events) {
    const data = event?.data;
    if (event?.type === 'turn/start') {
      turn = data?.turn;
      step = reply = undefined;
    } else if (event?.type === 'turn/end') {
      if (data?.turn === turn && data?.reason?.kind === 'completed' && reply !== undefined) selected.add(reply);
      turn = step = reply = undefined;
    } else if (turn !== undefined && (data?.turn === undefined || data.turn === turn)) {
      if (event?.type === 'step/start' || (Number.isSafeInteger(data?.step) && data.step !== step)) {
        step = data?.step;
        reply = undefined;
      }
      if (event?.type === 'assistant/message') reply = event.seq;
    }
  }
  return selected;
}
