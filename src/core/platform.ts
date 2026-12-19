/**
 * 4.5 Windows parity.
 *
 * One place for platform checks and for the experimental "Windows compatibility" switch
 * (`perplexicodeKilo.experimental.windowsCompat`, `experimentalWindowsCompat` in settings.json,
 * `pcode --no-windows-compat`, `PCODE_WINDOWS_COMPAT=0`). The switch is ON by default.
 *
 * Rules for callers:
 *  - A plain correctness fix (crash, wrong path comparison, CRLF corruption) is unconditional:
 *    use `isWindows()`.
 *  - Anything that changes what a Windows user sees compared to 4.4 (another shell, command
 *    translation, output re-encoding, new heuristics) is gated with `windowsCompat()`, so turning
 *    the switch off restores the 4.4 behaviour.
 *
 * No `vscode` import: this module is shared by the extension host, the headless core and `pcode`.
 */

let platformOverride: NodeJS.Platform | undefined;
let compatSetting: boolean | undefined;
let compatFromSettingsFile: boolean | undefined;

/** `process.platform`, or the value forced by a test. */
export function currentPlatform(): NodeJS.Platform {
  return platformOverride ?? process.platform;
}

export function isWindows(): boolean {
  return currentPlatform() === 'win32';
}

function envSwitch(): boolean | undefined {
  const raw = process.env.PCODE_WINDOWS_COMPAT;
  if (raw === undefined) { return undefined; }
  const value = raw.trim().toLowerCase();
  if (value === '0' || value === 'false' || value === 'off' || value === 'no') { return false; }
  if (value === '1' || value === 'true' || value === 'on' || value === 'yes') { return true; }
  return undefined;
}

/**
 * Value of the experimental switch on any platform. Precedence: explicit value (IDE setting or CLI
 * flag), then `PCODE_WINDOWS_COMPAT`, then `windowsCompat` from settings.json, then the default `true`.
 */
export function windowsCompatSetting(): boolean {
  return compatSetting ?? envSwitch() ?? compatFromSettingsFile ?? true;
}

/** Where the current value comes from, for `pcode doctor` and diagnostics. */
export function windowsCompatSource(): 'setting' | 'env' | 'settings.json' | 'default' {
  if (compatSetting !== undefined) { return 'setting'; }
  if (envSwitch() !== undefined) { return 'env'; }
  if (compatFromSettingsFile !== undefined) { return 'settings.json'; }
  return 'default';
}

/** True only on Windows with the experimental compatibility layer switched on. */
export function windowsCompat(): boolean {
  return isWindows() && windowsCompatSetting();
}

/** Called by the extension (VS Code setting) and the CLI (`--windows-compat` / `--no-windows-compat`). `undefined` clears it. */
export function setWindowsCompat(enabled: boolean | undefined): void {
  compatSetting = enabled;
}

/** Called by `loadSettings()` with `windowsCompat` from `.perplexicode/settings.json` / `~/.perplexicode/settings.json`. */
export function setWindowsCompatFromSettingsFile(enabled: boolean | undefined): void {
  compatFromSettingsFile = enabled;
}

/** Tests only: pretend to run on another platform. `undefined` restores the real one. */
export function setPlatformForTests(platform: NodeJS.Platform | undefined): void {
  platformOverride = platform;
}
