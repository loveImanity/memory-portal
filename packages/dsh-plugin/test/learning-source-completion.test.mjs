import test from 'node:test';
import {runInstalled} from './support/installed.mjs';

// The installed-DSH child owns the real foreground tool call and the rig matrix.
// Keeping this wrapper tiny ensures the behavioural suite is never skipped.
test('foreground source completion resolves authoritative completed history', () => {
  runInstalled(new URL('./support/learning-source-completion-native.mjs', import.meta.url));
});
