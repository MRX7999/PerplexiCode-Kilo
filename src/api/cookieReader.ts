import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { execFileSync } from 'child_process';
import { isWindows, windowsCompat } from '../core/platform';
import { getWindowsLocalAppData } from './winBrowser';

export type CookieReadFailureReason = 'app-bound-encryption' | 'browser-locked' | null;

/**
 * Strip `PSModulePath` (in any casing) from the environment passed to Windows PowerShell 5.1
 * (`powershell.exe`). When the parent process was launched from PowerShell 7 (`pwsh`),
 * inherited PS7 module paths cause Windows PowerShell 5.1 to fail autoloading built-in modules.
 */
export function stripPsModulePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'psmodulepath') { continue; }
    clean[key] = value;
  }
  return clean;
}

export interface CookieReaderDeps {
  execFileSync?: typeof execFileSync;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  readFileSync?: typeof fs.readFileSync;
  copyFileSync?: typeof fs.copyFileSync;
  readdirSync?: typeof fs.readdirSync;
}

/**
 * Reads cookies directly from Chrome/Edge/Brave/Comet SQLite database on Windows.
 *
 * Note: Chrome 127+ / Edge 130+ encrypt cookies with App-Bound Encryption (`v20`),
 * which cannot be decrypted with the classic DPAPI key without elevation. When `v20`
 * cookies are encountered and fail decryption, `lastFailureReason` is set to
 * `'app-bound-encryption'` so the caller can guide the user to Auto Login or Manual Paste.
 */
export class ChromeCookieReader {
  private readonly deps: Required<CookieReaderDeps>;
  lastFailureReason: CookieReadFailureReason = null;
  lastFailureBrowser: string | null = null;

  constructor(deps: CookieReaderDeps = {}) {
    this.deps = {
      execFileSync: deps.execFileSync ?? execFileSync,
      env: deps.env ?? process.env,
      existsSync: deps.existsSync ?? fs.existsSync,
      readFileSync: deps.readFileSync ?? fs.readFileSync,
      copyFileSync: deps.copyFileSync ?? fs.copyFileSync,
      readdirSync: deps.readdirSync ?? fs.readdirSync,
    };
  }

  /**
   * Check if Chromium browsers are running (which may lock the Cookies database).
   */
  isBrowserRunning(): boolean {
    if (!isWindows()) { return false; }
    try {
      const result = this.deps.execFileSync(
        'tasklist.exe',
        ['/FO', 'CSV', '/NH'],
        { encoding: 'utf-8', timeout: 5000, windowsHide: true, stdio: 'pipe' }
      );
      const pattern = windowsCompat()
        ? /^"(?:chrome|msedge|brave|comet)\.exe"/im
        : /^"(?:chrome|msedge)\.exe"/im;
      return pattern.test(String(result));
    } catch { return false; }
  }

  /**
   * Extract Perplexity cookies from installed Chromium browsers on Windows.
   */
  async getPerplexityCookies(): Promise<{ sessionToken: string; csrfToken: string } | null> {
    this.lastFailureReason = null;
    this.lastFailureBrowser = null;
    const browsers = this._getBrowserPaths();

    for (const browser of browsers) {
      try {
        const result = await this._readCookiesFrom(browser.userDataDir, browser.name);
        if (result) {
          this.lastFailureReason = null;
          this.lastFailureBrowser = null;
          return result;
        }
      } catch (err) {
        console.log(`PerplexiCode: Could not read cookies from ${browser.name}:`, err);
        continue;
      }
    }

    return null;
  }

  private async _readCookiesFrom(
    userDataDir: string,
    browserName: string
  ): Promise<{ sessionToken: string; csrfToken: string } | null> {
    const join = isWindows() ? path.win32.join : path.join;
    // Step 1: Get master key
    const localStatePath = join(userDataDir, 'Local State');
    if (!this.deps.existsSync(localStatePath)) { return null; }

    const localState = JSON.parse(String(this.deps.readFileSync(localStatePath, 'utf-8')));
    const encryptedKeyB64 = localState?.os_crypt?.encrypted_key;
    const hasAppBoundKey = Boolean(localState?.os_crypt?.app_bound_encrypted_key);
    if (!encryptedKeyB64) {
      if (hasAppBoundKey) {
        this.lastFailureReason = 'app-bound-encryption';
        this.lastFailureBrowser = browserName;
      }
      return null;
    }

    const encryptedKeyBuf = Buffer.from(encryptedKeyB64, 'base64');
    if (encryptedKeyBuf.length <= 5 || encryptedKeyBuf.subarray(0, 5).toString('ascii') !== 'DPAPI') {
      return null;
    }
    const dpapiBlob = encryptedKeyBuf.subarray(5); // Strip "DPAPI" prefix

    const masterKey = this._decryptDPAPI(dpapiBlob);
    if (!masterKey) { return null; }

    // Step 2: Find and read Cookies database
    const profiles = this._discoverProfiles(userDataDir);

    for (const profile of profiles) {
      const cookiePaths = [
        join(userDataDir, profile, 'Network', 'Cookies'),
        join(userDataDir, profile, 'Cookies'),
      ];

      for (const cookiePath of cookiePaths) {
        if (!this.deps.existsSync(cookiePath)) { continue; }

        try {
          const result = await this._extractFromSQLite(cookiePath, masterKey, browserName);
          if (result) {
            console.log(`PerplexiCode: Found Perplexity cookies in ${browserName} (${profile})`);
            return result;
          }
        } catch (e) {
          console.log(`PerplexiCode: SQLite read error for ${browserName}/${profile}:`, e);
          continue;
        }
      }
    }

    return null;
  }

  private _discoverProfiles(userDataDir: string): string[] {
    const base = ['Default', 'Profile 1', 'Profile 2', 'Profile 3'];
    if (!windowsCompat()) {
      return base;
    }
    try {
      const entries = this.deps.readdirSync(userDataDir, { withFileTypes: true });
      const extra = entries
        .filter((e) => e.isDirectory() && /^Profile \d+$/i.test(e.name) && !base.includes(e.name))
        .map((e) => e.name)
        .sort();
      return [...base, ...extra];
    } catch {
      return base;
    }
  }

  private async _readCookieDbBuffer(cookiePath: string, browserName: string): Promise<Buffer | null> {
    const tempPath = path.join(
      os.tmpdir(),
      `perplexicode_cookies_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.db`
    );

    const maxAttempts = windowsCompat() ? 3 : 1;
    let copied = false;
    let lastErr: any = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        this.deps.copyFileSync(cookiePath, tempPath);
        copied = true;
        break;
      } catch (e: any) {
        lastErr = e;
        if (attempt + 1 < maxAttempts && (e?.code === 'EBUSY' || e?.code === 'EPERM' || e?.code === 'EACCES')) {
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
          continue;
        }
        break;
      }
    }

    if (copied) {
      try {
        return this.deps.readFileSync(tempPath) as Buffer;
      } finally {
        try { fs.unlinkSync(tempPath); } catch {}
      }
    }

    // Windows compatibility fallback: try shared-read open directly if copyFileSync hit a lock
    if (windowsCompat() && (lastErr?.code === 'EBUSY' || lastErr?.code === 'EPERM' || lastErr?.code === 'EACCES')) {
      try {
        return this.deps.readFileSync(cookiePath) as Buffer;
      } catch (e: any) {
        lastErr = e;
      }
    }

    if (lastErr?.code === 'EBUSY' || lastErr?.code === 'EPERM' || lastErr?.code === 'EACCES') {
      this.lastFailureReason = 'browser-locked';
      this.lastFailureBrowser = browserName;
    }
    console.log('PerplexiCode: Cannot copy cookies file (browser still running?):', lastErr?.code);
    return null;
  }

  private async _extractFromSQLite(
    cookiePath: string,
    masterKey: Buffer,
    browserName: string
  ): Promise<{ sessionToken: string; csrfToken: string } | null> {
    const dbBuffer = await this._readCookieDbBuffer(cookiePath, browserName);
    if (!dbBuffer) { return null; }

    let sessionToken: string | null = null;
    let csrfToken: string | null = null;
    let sawAppBound = false;

    const initSqlJs = require('sql.js');
    const SQL = await initSqlJs();
    const db = new SQL.Database(dbBuffer);

    try {
      const stmt = db.prepare(`
        SELECT name, encrypted_value, value
        FROM cookies
        WHERE host_key LIKE '%perplexity.ai%'
          AND (
            name = '__Secure-next-auth.session-token'
            OR name = 'next-auth.csrf-token'
            OR name = '__Host-next-auth.csrf-token'
          )
      `);

      while (stmt.step()) {
        const row = stmt.getAsObject() as { name: string; encrypted_value: Uint8Array; value: string };
        let cookieValue = '';

        if (row.encrypted_value && row.encrypted_value.length > 0) {
          const encBuf = Buffer.from(row.encrypted_value);
          const decrypted = this._decryptCookieValueDetailed(encBuf, masterKey);
          if (decrypted.appBound) {
            sawAppBound = true;
          }
          cookieValue = decrypted.value || '';
        }
        if (!cookieValue && row.value) {
          cookieValue = row.value;
        }

        if (row.name === '__Secure-next-auth.session-token' && cookieValue) {
          sessionToken = cookieValue;
        }
        if ((row.name === 'next-auth.csrf-token' || row.name === '__Host-next-auth.csrf-token') && cookieValue) {
          csrfToken = cookieValue;
        }
      }

      stmt.free();
    } finally {
      db.close();
    }

    if (sessionToken && csrfToken) {
      return { sessionToken, csrfToken };
    }
    if (sawAppBound) {
      this.lastFailureReason = 'app-bound-encryption';
      this.lastFailureBrowser = browserName;
    }
    return null;
  }

  /**
   * Decrypts a Chromium AES-256-GCM cookie blob (`v10` / `v20`).
   * Reports `appBound: true` when a Chrome 127+ / Edge 130+ `v20` App-Bound Encrypted
   * cookie cannot be decrypted with the classic DPAPI master key.
   */
  _decryptCookieValueDetailed(
    encryptedValue: Buffer,
    masterKey: Buffer
  ): { value: string | null; appBound: boolean } {
    if (encryptedValue.length < 3 + 12 + 16) {
      return { value: null, appBound: false };
    }
    const prefix = encryptedValue.subarray(0, 3).toString('ascii');
    if (prefix !== 'v10' && prefix !== 'v20') {
      return { value: null, appBound: false };
    }

    try {
      const nonce = encryptedValue.subarray(3, 15);
      const ciphertext = encryptedValue.subarray(15, encryptedValue.length - 16);
      const authTag = encryptedValue.subarray(encryptedValue.length - 16);

      const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
      decipher.setAuthTag(authTag);

      let decrypted = decipher.update(ciphertext);
      decrypted = Buffer.concat([decrypted, decipher.final()]);

      return { value: decrypted.toString('utf-8'), appBound: false };
    } catch {
      return { value: null, appBound: prefix === 'v20' };
    }
  }

  private _decryptCookieValue(encryptedValue: Buffer, masterKey: Buffer): string | null {
    return this._decryptCookieValueDetailed(encryptedValue, masterKey).value;
  }

  _decryptDPAPI(dpapiBlob: Buffer): Buffer | null {
    if (!isWindows() || dpapiBlob.length === 0) { return null; }

    try {
      const b64 = dpapiBlob.toString('base64');
      const psScript = `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${b64}'); $d=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'); [Convert]::ToBase64String($d)`;
      const result = this.deps.execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          encoding: 'utf-8',
          timeout: 10000,
          windowsHide: true,
          stdio: 'pipe',
          env: stripPsModulePath(this.deps.env),
        }
      );
      const trimmed = String(result).trim();
      if (!trimmed) { return null; }
      const decoded = Buffer.from(trimmed, 'base64');
      return decoded.length > 0 ? decoded : null;
    } catch (err) {
      console.error('PerplexiCode: DPAPI decryption failed:', err);
      return null;
    }
  }

  _getBrowserPaths(): { name: string; userDataDir: string }[] {
    const results: { name: string; userDataDir: string }[] = [];
    if (!isWindows()) { return results; }
    const la = getWindowsLocalAppData(this.deps.env);
    if (!la) { return results; }

    const join = path.win32.join;
    const browsers = [
      { name: 'Chrome', dir: join(la, 'Google', 'Chrome', 'User Data') },
      { name: 'Edge', dir: join(la, 'Microsoft', 'Edge', 'User Data') },
      { name: 'Brave', dir: join(la, 'BraveSoftware', 'Brave-Browser', 'User Data') },
    ];
    if (windowsCompat()) {
      browsers.push({ name: 'Comet', dir: join(la, 'Perplexity', 'Comet', 'User Data') });
    }
    for (const b of browsers) {
      if (this.deps.existsSync(b.dir)) { results.push({ name: b.name, userDataDir: b.dir }); }
    }

    return results;
  }
}
