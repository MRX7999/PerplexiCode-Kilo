import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isWindows, setPlatformForTests, setWindowsCompat, windowsCompat } from '../src/core/platform';

test('4.5 (approval): platform override and experimental Windows compatibility switch', () => {
  try {
    setPlatformForTests('win32');
    assert.equal(isWindows(), true);
    assert.equal(windowsCompat(), true);
    setWindowsCompat(false);
    assert.equal(windowsCompat(), false);
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
  }
});
