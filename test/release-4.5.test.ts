import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import {
  isWindows,
  setPlatformForTests,
  setWindowsCompat,
  setWindowsCompatFromSettingsFile,
  windowsCompat,
  windowsCompatSetting,
  windowsCompatSource,
} from '../src/core/platform';

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

function reset(): void {
  setPlatformForTests(undefined);
  setWindowsCompat(undefined);
  setWindowsCompatFromSettingsFile(undefined);
}

function withEnv<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env.PCODE_WINDOWS_COMPAT;
  if (value === undefined) delete process.env.PCODE_WINDOWS_COMPAT;
  else process.env.PCODE_WINDOWS_COMPAT = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.PCODE_WINDOWS_COMPAT;
    else process.env.PCODE_WINDOWS_COMPAT = saved;
    reset();
  }
}

test('4.5: the Windows compatibility switch is on by default and only ever true on Windows', () => {
  withEnv(undefined, () => {
    assert.equal(windowsCompatSetting(), true);
    assert.equal(windowsCompatSource(), 'default');
    for (const platform of ['linux', 'darwin'] as const) {
      setPlatformForTests(platform);
      assert.equal(isWindows(), false);
      assert.equal(windowsCompat(), false, `${platform}: the layer must stay off`);
      setWindowsCompat(true);
      assert.equal(windowsCompat(), false, `${platform}: an explicit true must not switch it on`);
      setWindowsCompat(undefined);
    }
    setPlatformForTests('win32');
    assert.equal(windowsCompat(), true);
  });
});

test('4.5: switch precedence — IDE setting / CLI flag, then PCODE_WINDOWS_COMPAT, then settings.json, then default', () => {
  withEnv(undefined, () => {
    setPlatformForTests('win32');
    setWindowsCompatFromSettingsFile(false);
    assert.equal(windowsCompat(), false);
    assert.equal(windowsCompatSource(), 'settings.json');

    process.env.PCODE_WINDOWS_COMPAT = '1';
    assert.equal(windowsCompat(), true);
    assert.equal(windowsCompatSource(), 'env');

    setWindowsCompat(false);
    assert.equal(windowsCompat(), false);
    assert.equal(windowsCompatSource(), 'setting');

    setWindowsCompat(undefined);
    for (const off of ['0', 'false', 'OFF', ' no ']) {
      process.env.PCODE_WINDOWS_COMPAT = off;
      assert.equal(windowsCompat(), false, `PCODE_WINDOWS_COMPAT=${off}`);
    }
    process.env.PCODE_WINDOWS_COMPAT = 'maybe';
    assert.equal(windowsCompatSource(), 'settings.json', 'an unknown value is ignored, not treated as off');
  });
});

test('4.5: package.json, package-lock.json, CHANGELOG, README and SECURITY describe the release', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.match(pkg.version, /^4\.([5-9]|\d{2,})\.\d+$/);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);

  const setting = pkg.contributes.configuration.properties['perplexicodeKilo.agent.windowsCompat'];
  assert.equal(setting.type, 'boolean');
  assert.equal(setting.default, true, 'the experimental layer ships switched on');
  assert.match(setting.description, /Experimental/);
  assert.equal(
    pkg.contributes.configuration.properties['perplexicodeKilo.agent.projectMode'].default,
    false,
    'Project mode uploads workspace code and stays opt-in'
  );

  assert.match(read('CHANGELOG.md'), /^## \[4\.5\.0\]/m);
  const readme = read('README.md');
  for (const needle of ['perplexicodeKilo.agent.windowsCompat', '--no-windows-compat', 'PCODE_WINDOWS_COMPAT', 'PCODE_WINDOWS_SHELL']) {
    assert.ok(readme.includes(needle), `README mentions ${needle}`);
  }
  assert.match(read('SECURITY.md'), /named pipe/i);
});

test('4.5: CI runs the test suites on Windows as well as Linux', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /runs-on:\s*windows-latest/);
  assert.match(ci, /runs-on:\s*ubuntu-/);
});
