// Eligibility is shared by previews, planning and the final transactional check.
export function exclusion(task) {
  if (!task || !['failed','interrupted'].includes(task.state)) return null;
  if (['history_turn_secret','private_evidence','secret_evidence'].includes(task.reason)) return 'secret';
  // A combined input can exceed the budget even if every turn fits separately.
  if (['too_large','history_turn_too_large'].includes(task.reason) && task.selection.turns.length === 1) return 'tooLarge';
  return null;
}

export function canExtract(task, {trigger, redo}) {
  if (!task) return true;
  if (trigger === 'auto' || exclusion(task)) return false;
  if (task.state === 'succeeded') return trigger === 'manual' && redo;
  return task.state === 'failed' || task.state === 'interrupted';
}
