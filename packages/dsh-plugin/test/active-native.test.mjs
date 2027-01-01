import test from 'node:test';
import {runInstalled} from './support/installed.mjs';

// The installed-DSH child runs the behavioural suite in support/active-native.mjs.
// Keeping the outer file tiny ensures the native suite is never silently skipped.
test('active learning native scenarios in the installed DSH runtime', () => {
  runInstalled(new URL('./support/active-native.mjs', import.meta.url));
});
