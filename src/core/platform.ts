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
 * Value of the experimental switch on any platform: explicit setting (IDE setting, settings.json,
 * CLI flag) first, then `PCODE_WINDOWS_COMPAT`, then the default `true`.
 */
export function windowsCompatSetting(): boolean {
  return compatSetting ?? envSwitch() ?? true;
}

/** True only on Windows with the experimental compatibility layer switched on. */
export function windowsCompat(): boolean {
  return isWindows() && windowsCompatSetting();
}

/** Called by the extension (configuration) and the CLI (settings + flags). `undefined` clears it. */
export function setWindowsCompat(enabled: boolean | undefined): void {
  compatSetting = enabled;
}

/** Tests only: pretend to run on another platform. `undefined` restores the real one. */
export function setPlatformForTests(platform: NodeJS.Platform | undefined): void {
  platformOverride = platform;
}
