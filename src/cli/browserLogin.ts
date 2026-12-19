import * as fs from 'fs';
import * as path from 'path';
import { perplexicodeHome } from '../core/journal';
import { detectBrowserExecutable } from '../api/winBrowser';

/** Same browser candidates as the extension's LoginProvider, plus PCODE_BROWSER override. */
export function detectBrowserPath(): string | null {
  return detectBrowserExecutable({ checkEnvOverride: true });
}

/**
 * Opens a real browser window (dedicated profile in ~/.perplexicode/browser-profile), waits until
 * the user is logged in to perplexity.ai and returns the session cookies. Nothing is printed.
 */
export async function browserLogin(log: (line: string) => void, timeoutMs = 5 * 60 * 1000): Promise<{ sessionToken: string; csrfToken: string; fullCookies: string } | null> {
  const browserPath = detectBrowserPath();
  if (!browserPath) {
    throw new Error('Chrome / Edge / Brave not found. Set PCODE_BROWSER=/path/to/browser or use `pcode login` and paste the Cookie header.');
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const puppeteer = require('puppeteer-core') as typeof import('puppeteer-core');
  const profile = path.join(perplexicodeHome(), 'browser-profile');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: false,
    defaultViewport: null,
    userDataDir: profile,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--window-size=1100,750'],
  });
  try {
    const page = (await browser.pages())[0] || await browser.newPage();
    await page.evaluateOnNewDocument(`Object.defineProperty(navigator, 'webdriver', { get: () => undefined });`);
    await page.goto('https://www.perplexity.ai', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => undefined);
    log('Log in to Perplexity in the opened window. Waiting for the session cookie...');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!browser.connected) return null;
      const cookies = await page.cookies('https://www.perplexity.ai').catch(() => []);
      const session = cookies.find((cookie) => cookie.name === '__Secure-next-auth.session-token');
      if (session?.value) {
        const csrf = cookies.find((cookie) => cookie.name === 'next-auth.csrf-token' || cookie.name === '__Host-next-auth.csrf-token');
        return {
          sessionToken: session.value,
          csrfToken: csrf?.value || '',
          fullCookies: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return null;
  } finally {
    await browser.close().catch(() => undefined);
  }
}
