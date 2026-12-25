import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Frame,
  type Locator,
  type Page,
} from 'playwright';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
import type { AppConfig } from '../server/config.js';
import type { Logger } from '../server/log.js';
import {
  CaptchaSlider,
  MIN_CAPTCHA_CONFIDENCE,
  MIN_CAPTCHA_MARGIN,
  type SliderMatchResult,
} from './captcha.js';

const HOME_URL = 'https://juejin.cn/';
const LOGIN_COOKIE_NAMES = new Set([
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
  'sid_guard',
  'passport_csrf_token',
]);

const BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=VizDisplayCompositor',
  '--lang=zh-CN',
];

interface CaptchaImageInfo {
  src: string;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface CaptchaGeometry {
  /** 滑块图片顶部相对背景图顶部的偏移（CSS 像素） */
  slideTop: number;
  /** 滑块图片左侧相对背景图左侧的初始偏移（CSS 像素） */
  slideLeft: number;
  backgroundDisplayWidth: number;
  backgroundDisplayHeight: number;
  slideDisplayWidth: number;
  slideDisplayHeight: number;
  backgroundNaturalWidth: number;
  backgroundNaturalHeight: number;
  slideNaturalWidth: number;
  slideNaturalHeight: number;
}

function imageExtension(buffer: Buffer): string {
  if (buffer.length >= 8 && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return 'png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  if (buffer.length >= 3 && buffer.subarray(0, 3).toString('ascii') === 'GIF') {
    return 'gif';
  }
  return 'bin';
}

async function launchBrowser(config: AppConfig): Promise<Browser> {
  return chromium.launch({
    headless: config.playwrightHeadless,
    args: BROWSER_ARGS,
    // 不依赖 slowMo 制造节奏，拖动轨迹由 generateHumanTrack 精确控制
    slowMo: 0,
  });
}

/** 抹掉常见的自动化/无头痕迹，降低字节验证码风控概率 */
const STEALTH_INIT_SCRIPT = `
(() => {
  const patch = (obj, key, value) => {
    try { Object.defineProperty(obj, key, { get: () => value, configurable: true }); } catch {}
  };
  patch(Navigator.prototype, 'webdriver', false);
  patch(navigator, 'webdriver', false);
  patch(navigator, 'hardwareConcurrency', 8);
  patch(navigator, 'deviceMemory', 8);
  patch(navigator, 'languages', ['zh-CN', 'zh']);
  // 伪装成 Windows 桌面 Chrome，与真实桌面环境保持一致
  patch(navigator, 'platform', 'Win32');
  try {
    if (navigator.userAgentData) {
      Object.defineProperty(navigator, 'userAgentData', {
        get: () => ({
          brands: [
            { brand: 'Chromium', version: '139' },
            { brand: 'Google Chrome', version: '139' },
            { brand: 'Not?A_Brand', version: '99' },
          ],
          mobile: false,
          platform: 'Windows',
          getHighEntropyValues: () =>
            Promise.resolve({
              architecture: 'x86',
              bitness: '64',
              model: '',
              platform: 'Windows',
              platformVersion: '15.0.0',
              fullVersionList: [
                { brand: 'Chromium', version: '139.0.7258.128' },
                { brand: 'Google Chrome', version: '139.0.7258.128' },
                { brand: 'Not?A_Brand', version: '99.0.0.0' },
              ],
            }),
          uaFullVersion: '139.0.7258.128',
        }),
        configurable: true,
      });
    }
  } catch {}
  try {
    Object.defineProperty(navigator, 'plugins', {
      get: () => {
        const arr = [
          { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
          { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
          { name: 'Native Client', filename: 'internal-nacl-plugin' },
        ];
        arr.item = (i) => arr[i];
        arr.namedItem = (n) => arr.find((p) => p.name === n) || null;
        arr.refresh = () => {};
        return arr;
      },
      configurable: true,
    });
  } catch {}
  try {
    if (!window.chrome) window.chrome = {};
    if (!window.chrome.runtime) window.chrome.runtime = {};
  } catch {}
  try {
    const originalQuery = navigator.permissions && navigator.permissions.query;
    if (originalQuery) {
      navigator.permissions.query = (desc) =>
        desc && desc.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : originalQuery.call(navigator.permissions, desc);
    }
  } catch {}
  try {
    const getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (name) {
      if (name === 37445) return 'Google Inc. (NVIDIA)';
      if (name === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return getParameter.call(this, name);
    };
    const getParameter2 = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function (name) {
      if (name === 37445) return 'Google Inc. (NVIDIA)';
      if (name === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return getParameter2.call(this, name);
    };
  } catch {}
})();
`;

async function newSessionContext(
  browser: Browser,
  storageStatePath?: string,
): Promise<BrowserContext> {
  const options: Parameters<Browser['newContext']>[0] = {
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
  };
  if (storageStatePath) {
    options.storageState = storageStatePath;
  }
  const context = await browser.newContext(options);
  await context.addInitScript(STEALTH_INIT_SCRIPT).catch(() => undefined);
  return context;
}

async function writeStateFile(statePath: string, state: StorageState): Promise<void> {
  await fs.mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
  try {
    await fs.chmod(statePath, 0o600);
  } catch {
    // ignore
  }
}

type RawCookie = Record<string, unknown>;

function toPlaywrightCookie(raw: RawCookie): StorageState['cookies'][number] | null {
  const name = String(raw.name ?? raw.key ?? '').trim();
  const value = String(raw.value ?? '');
  if (!name) return null;
  let domain = String(raw.domain ?? '.juejin.cn').trim() || '.juejin.cn';
  if (!domain.startsWith('.') && !domain.includes('.')) domain = `.${domain}`;
  const sameSiteRaw = String(raw.sameSite ?? raw.same_site ?? '').toLowerCase();
  let sameSite: 'Strict' | 'Lax' | 'None' = 'Lax';
  if (sameSiteRaw.includes('none') || sameSiteRaw === 'no_restriction') sameSite = 'None';
  else if (sameSiteRaw.includes('strict')) sameSite = 'Strict';
  const rawExpires = Number(raw.expires ?? raw.expirationDate ?? -1);
  const expires =
    Number.isFinite(rawExpires) && rawExpires > 0
      ? Math.floor(rawExpires)
      : Math.floor(Date.now() / 1000) + 7 * 86400;
  return {
    name,
    value,
    domain,
    path: String(raw.path ?? '/') || '/',
    expires,
    httpOnly: Boolean(raw.httpOnly ?? raw.httponly ?? false),
    secure: Boolean(raw.secure ?? false),
    sameSite,
  };
}

function parseCookieString(text: string): StorageState['cookies'] {
  const cookies = text
    .split(/;\s+/)
    .map((pair) => {
      const idx = pair.indexOf('=');
      if (idx <= 0) return null;
      return toPlaywrightCookie({
        name: pair.slice(0, idx).trim(),
        value: pair.slice(idx + 1).trim(),
        domain: '.juejin.cn',
      });
    })
    .filter((c): c is StorageState['cookies'][number] => c !== null);
  if (cookies.length === 0) throw new Error('cookie 字符串解析结果为空');
  return cookies;
}

/**
 * 把多种来源的登录态统一成 Playwright storageState：
 * - Playwright storage state（cookies + origins）
 * - Cookie-Editor 等扩展导出的 cookie 数组
 * - 直接粘贴的 cookie 请求头字符串（name=value; ...）
 */
function normalizeLoginState(input: unknown): StorageState {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return normalizeLoginState(JSON.parse(trimmed));
    }
    return { cookies: parseCookieString(trimmed), origins: [] };
  }
  if (Array.isArray(input)) {
    const cookies = input
      .map((c) => toPlaywrightCookie(c as RawCookie))
      .filter((c): c is StorageState['cookies'][number] => c !== null);
    if (cookies.length === 0) throw new Error('未解析到任何 cookie');
    return { cookies, origins: [] };
  }
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    const rawCookies = Array.isArray(obj.cookies)
      ? obj.cookies
      : Array.isArray(obj.data)
        ? obj.data
        : null;
    if (rawCookies) {
      const cookies = rawCookies
        .map((c) => toPlaywrightCookie(c as RawCookie))
        .filter((c): c is StorageState['cookies'][number] => c !== null);
      if (cookies.length === 0) throw new Error('未解析到任何 cookie');
      return {
        cookies,
        origins: Array.isArray(obj.origins)
          ? (obj.origins as StorageState['origins'])
          : [],
      };
    }
  }
  throw new Error(
    '无法识别的登录状态格式，请提供 Playwright storage state、cookie 数组或 cookie 字符串',
  );
}

async function visibleWithin(locator: Locator, timeout: number): Promise<boolean> {
  try {
    await locator.first().waitFor({ state: 'visible', timeout });
    return true;
  } catch {
    return false;
  }
}

async function hasAvatar(page: Page): Promise<boolean> {
  return visibleWithin(page.locator('.avatar-wrapper'), 1000);
}

export interface StoredLoginCheck {
  loggedIn: boolean;
  message: string;
}

/** 服务器端掘金登录会话：浏览器在服务器上运行，把画面以截图形式提供给前端操作 */
export class JuejinLoginManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private status: 'idle' | 'waiting' | 'success' | 'failed' = 'idle';
  private error: string | undefined;
  private message: string | undefined;
  private startedAt: number | null = null;
  private lastActivityAt: number | null = null;
  private captchaSolving = false;
  private completingLogin = false;
  private readonly captchaSolver = new CaptchaSlider();
  /** 每次 start/cancel/完成递增，用于识别已被取消的过期启动流程 */
  private sessionSeq = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
  ) {}

  getStatus(): {
    active: boolean;
    status: string;
    error?: string;
    message?: string;
    captchaSolving: boolean;
    startedAt: string | null;
    hasStateFile: boolean;
  } {
    return {
      active: Boolean(this.page && !this.page.isClosed()),
      status: this.status,
      error: this.error,
      message: this.message,
      captchaSolving: this.captchaSolving,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      hasStateFile: this.hasStateFileSync(),
    };
  }

  private hasStateFileSync(): boolean {
    try {
      return fsSync.existsSync(this.config.juejinStatePath);
    } catch {
      return false;
    }
  }

  async hasStateFile(): Promise<boolean> {
    try {
      await fs.access(this.config.juejinStatePath);
      return true;
    } catch {
      return false;
    }
  }

  async start(): Promise<ReturnType<JuejinLoginManager['getStatus']>> {
    const seq = ++this.sessionSeq;
    this.status = 'idle';
    await this.closeBrowser();
    if (seq !== this.sessionSeq) return this.getStatus();
    this.error = undefined;
    this.message = undefined;
    this.captchaSolving = false;
    this.completingLogin = false;
    this.status = 'waiting';
    this.startedAt = Date.now();
    this.lastActivityAt = Date.now();
    let browser: Browser | null = null;
    try {
      browser = await launchBrowser(this.config);
      const context = await newSessionContext(browser);
      const page = await context.newPage();
      if (seq !== this.sessionSeq) {
        await browser.close().catch(() => undefined);
        return this.getStatus();
      }
      this.browser = browser;
      this.context = context;
      this.page = page;
      this.attachCaptchaNetworkLog(context);
      page.on('close', () => {
        if (this.status === 'waiting' && this.page === page) {
          this.status = 'failed';
          this.error = '登录页面已被关闭';
        }
      });
      await page.goto(this.config.juejinLoginUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      await page.waitForTimeout(1200);
      await this.warmUpPointer(page);
      if (seq !== this.sessionSeq) {
        await this.closeBrowser();
        return this.getStatus();
      }
      const prefill = await this.prefillLogin(page);
      if (seq !== this.sessionSeq) {
        await this.closeBrowser();
        return this.getStatus();
      }
      this.log.info('已打开掘金登录页，等待用户扫码或输入验证码');
      if (
        this.config.juejinAutoLogin &&
        this.config.juejinUsername &&
        this.config.juejinPassword
      ) {
        if (prefill.account && prefill.password) {
          this.message = '已预填账号密码，正在自动登录...';
          void this.runAutoLogin(seq, page);
        } else {
          this.message = '自动登录失败：未能预填账号或密码，请检查登录页面后手动操作';
          this.log.warn(this.message);
        }
      }
      return this.getStatus();
    } catch (error) {
      if (browser) {
        await browser.close().catch(() => undefined);
        if (this.browser === browser) {
          this.browser = null;
          this.context = null;
          this.page = null;
        }
      }
      if (seq === this.sessionSeq) {
        this.status = 'failed';
        this.error = `打开掘金登录页失败: ${(error as Error).message}`;
        this.startedAt = null;
        this.log.error(this.error);
      } else {
        this.log.info('登录启动流程已被取消');
      }
      return this.getStatus();
    }
  }

  /**
   * 使用配置中的掘金账号密码预填登录表单。
   * 账号密码可以在配置文件中用 `enc:v1:` 密文保存，由 config 解密后传入，不会写入日志。
   */
  private async prefillLogin(
    page: Page,
  ): Promise<{ account: boolean; password: boolean }> {
    const username = this.config.juejinUsername;
    const password = this.config.juejinPassword;
    if (!username && !password) return { account: false, password: false };

    if (password) {
      try {
        const pwdTab = page.getByText('密码登录', { exact: true }).first();
        if (await visibleWithin(pwdTab, 2500)) {
          await pwdTab.click();
          await page.waitForTimeout(500);
        }
      } catch {
        // 登录页可能已经默认处于密码登录模式
      }
      let filledAccount = false;
      let filledPassword = false;
      try {
        if (username) {
          const accountInput = page
            .locator(
              'input[name="loginPhoneOrEmail"], input[placeholder*="邮箱/手机号"], input[placeholder*="手机号"], input[type="text"]',
            )
            .first();
          if (await visibleWithin(accountInput, 2500)) {
            await accountInput.fill(username);
            filledAccount = true;
            await page.waitForTimeout(250 + Math.round(Math.random() * 350));
          }
        }
        const passwordInput = page
          .locator('input[name="loginPassword"], input[type="password"]')
          .first();
        if (await visibleWithin(passwordInput, 2500)) {
          await passwordInput.fill(password);
          filledPassword = true;
          await page.waitForTimeout(200 + Math.round(Math.random() * 300));
        }
      } catch (error) {
        this.log.warn(`预填掘金登录表单失败: ${(error as Error).message}`);
      }
      if (filledAccount || filledPassword) {
        this.log.info('已预填掘金登录账号/密码，请在登录画面中完成登录（如有验证码请按提示操作）');
      }
      return { account: filledAccount, password: filledPassword };
    }

    let filledAccount = false;
    if (username) {
      try {
        const input = page
          .locator('input[name="mobile"], input[placeholder*="手机号"], input[type="text"]')
          .first();
        if (await visibleWithin(input, 2000)) {
          await input.fill(username);
          filledAccount = true;
          this.log.info('已预填掘金账号，请在登录画面中获取验证码或扫码登录');
        }
      } catch (error) {
        this.log.warn(`预填掘金账号失败: ${(error as Error).message}`);
      }
    }
    return { account: filledAccount, password: false };
  }

  private isPageActive(seq: number, page: Page): boolean {
    return (
      seq === this.sessionSeq &&
      this.status === 'waiting' &&
      this.page === page &&
      !page.isClosed()
    );
  }

  private async captchaFrameNow(page: Page): Promise<Frame | null> {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      try {
        const locator = frame
          .locator('img#captcha_verify_image, img#captcha-verify_img_slide, #captcha_verify_image')
          .first();
        if ((await locator.count()) > 0 && (await locator.isVisible().catch(() => false))) {
          return frame;
        }
      } catch {
        // frame 可能正在导航或已销毁
      }
    }
    return null;
  }

  /** 判断当前验证码的滑块是否还在起点（用于区分新刷新出来的验证码和失败后停在终点的滑块） */
  private async isCaptchaSliderAtStart(frame: Frame): Promise<boolean> {
    try {
      const bg = frame.locator('img#captcha_verify_image, #captcha_verify_image').first();
      const slide = frame
        .locator('img#captcha-verify_img_slide, #captcha-verify_img_slide')
        .first();
      const [bgBox, slideBox] = await Promise.all([
        bg.boundingBox(),
        slide.boundingBox(),
      ]);
      if (!bgBox || !slideBox) return false;
      return slideBox.x - bgBox.x <= 3;
    } catch {
      return false;
    }
  }

  private async waitForCaptchaFrame(page: Page, timeoutMs: number): Promise<Frame | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (page.isClosed()) return null;
      const frame = await this.captchaFrameNow(page);
      if (frame) return frame;
      await page.waitForTimeout(300).catch(() => undefined);
    }
    return null;
  }

  private async isLoggedInNow(page: Page): Promise<boolean> {
    return page
      .locator('.avatar-wrapper')
      .first()
      .isVisible()
      .catch(() => false);
  }

  private async getLoginErrorText(page: Page): Promise<string | null> {
    try {
      const text = await page.locator('body').innerText({ timeout: 1500 });
      const match = text.match(
        /(账号或密码错误[^\n]*|手机号或密码错误[^\n]*|密码错误[^\n]*|账号已?被?锁定[^\n]*|账号异常[^\n]*|操作过于频繁[^\n]*|操作过快[^\n]*|登录失败[^\n]*)/,
      );
      return match ? match[1].trim() : null;
    } catch {
      return null;
    }
  }

  /** 在页面上做几次自然的指针移动，让字节安全 SDK 先收到真实 mousemove 事件 */
  private async warmUpPointer(page: Page): Promise<void> {
    try {
      const moves = 3 + Math.floor(Math.random() * 3);
      for (let i = 0; i < moves; i += 1) {
        const x = 200 + Math.random() * 860;
        const y = 140 + Math.random() * 580;
        await page.mouse.move(x, y, {
          steps: 8 + Math.floor(Math.random() * 10),
        });
        await page.waitForTimeout(120 + Math.round(Math.random() * 220));
      }
    } catch {
      // 指针预热失败不影响登录主流程
    }
  }

  /** 读取滑块 iframe 或主页面中明确的风控拒绝提示 */
  private async getCaptchaRejectionText(
    frame: Frame,
    page: Page,
  ): Promise<string | null> {
    for (const scope of [frame, page.mainFrame()]) {
      try {
        const text = await scope.locator('body').innerText({ timeout: 1200 });
        const match = text.match(/(操作过快[^\n]*|验证码已失效[^\n]*)/);
        if (match) return match[1].trim();
      } catch {
        // iframe 可能已被销毁或正在刷新
      }
    }
    return null;
  }

  private async fetchCaptchaImage(
    page: Page,
    frameUrl: string,
    src: string,
    locator: Locator,
  ): Promise<Buffer> {
    if (src.startsWith('data:')) {
      const comma = src.indexOf(',');
      if (comma !== -1) {
        const meta = src.slice(0, comma);
        const data = src.slice(comma + 1);
        return Buffer.from(data, meta.includes(';base64') ? 'base64' : 'utf8');
      }
    }
    const base = frameUrl && frameUrl !== 'about:blank' ? frameUrl : page.url();
    try {
      const resolved = new URL(src, base).toString();
      const response = await page.context().request.get(resolved, {
        headers: { Referer: base },
        timeout: 15_000,
      });
      if (response.ok()) return await response.body();
    } catch {
      // 下载失败时继续尝试页面内 fetch 与截图兜底
    }
    try {
      const dataUrl = await locator.evaluate(async (element) => {
        const img = element as HTMLImageElement;
        const response = await fetch(img.src, { credentials: 'include' });
        const blob = await response.blob();
        return await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
      });
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
        const comma = dataUrl.indexOf(',');
        if (comma !== -1) return Buffer.from(dataUrl.slice(comma + 1), 'base64');
      }
    } catch {
      // 继续使用元素截图
    }
    try {
      return await locator.screenshot({ type: 'png' });
    } catch {
      throw new Error('无法下载验证码背景图或滑块图');
    }
  }

  private async readCaptchaImageInfo(locator: Locator): Promise<CaptchaImageInfo> {
    return locator.evaluate((element) => {
      const img = element as HTMLImageElement;
      const rect = img.getBoundingClientRect();
      return {
        src: img.currentSrc || img.src || img.getAttribute('src') || '',
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      };
    });
  }

  private async findCaptchaDragHandle(
    frame: Frame,
    fallback: Locator,
  ): Promise<Locator> {
    const selectors = [
      '.captcha-slider-btn',
      '.dragger-item',
      '.secsdk-captcha-drag-icon',
      '.captcha-slider-box',
    ];
    for (const selector of selectors) {
      try {
        const locator = frame.locator(selector).first();
        if ((await locator.count()) === 0) continue;
        if (!(await locator.isVisible().catch(() => false))) continue;
        const box = await locator.boundingBox();
        if (box && box.width > 4 && box.height > 4) return locator;
      } catch {
        // 继续尝试下一个选择器
      }
    }
    return fallback;
  }

  private async saveCaptchaDebugSample(params: {
    seq: number;
    bgBuffer: Buffer;
    slideBuffer: Buffer;
    geometry: CaptchaGeometry;
    match: SliderMatchResult | null;
    reason: string;
  }): Promise<string | null> {
    const parent =
      this.config.captchaSamplesDir || path.join(this.config.dataDir, 'captcha-samples');
    try {
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '');
      const dir = path.join(parent, `${stamp}-s${params.seq}`);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.chmod(dir, 0o700).catch(() => undefined);

      const bgExt = imageExtension(params.bgBuffer);
      const slideExt = imageExtension(params.slideBuffer);
      await fs.writeFile(path.join(dir, `background.${bgExt}`), params.bgBuffer, {
        mode: 0o600,
      });
      await fs.writeFile(path.join(dir, `slide.${slideExt}`), params.slideBuffer, {
        mode: 0o600,
      });
      const debugInfo = {
        savedAt: new Date().toISOString(),
        reason: params.reason,
        geometry: params.geometry,
        thresholds: {
          minConfidence: MIN_CAPTCHA_CONFIDENCE,
          minMargin: MIN_CAPTCHA_MARGIN,
        },
        match: params.match,
      };
      await fs.writeFile(
        path.join(dir, 'match.json'),
        JSON.stringify(debugInfo, null, 2),
        { mode: 0o600 },
      );

      if (params.match) {
        try {
          const meta = await sharp(params.bgBuffer).metadata();
          const width = meta.width || params.match.backgroundWidth;
          const height = meta.height || params.match.backgroundHeight;
          const m = params.match;
          const rects = [
            `<rect x="${m.bestX}" y="${m.bestY}" width="${m.templateWidth}" height="${m.templateHeight}" fill="none" stroke="#00ff66" stroke-width="4"/>`,
            `<rect x="${m.runnerUpX}" y="${m.runnerUpY}" width="${m.templateWidth}" height="${m.templateHeight}" fill="none" stroke="#ff9900" stroke-width="3" stroke-dasharray="8 6"/>`,
          ].join('');
          const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${rects}</svg>`;
          const annotated = await sharp(params.bgBuffer)
            .flatten({ background: '#000000' })
            .composite([{ input: Buffer.from(svg) }])
            .png()
            .toBuffer();
          await fs.writeFile(path.join(dir, 'match.png'), annotated, { mode: 0o600 });
        } catch (error) {
          this.log.warn(`生成验证码匹配调试图失败: ${(error as Error).message}`);
        }
      }

      // 仅保留最近 30 次样本，避免长期运行占满数据盘
      try {
        const entries = await fs.readdir(parent, { withFileTypes: true });
        const dirs = entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort();
        for (const name of dirs.slice(0, Math.max(0, dirs.length - 30))) {
          await fs.rm(path.join(parent, name), { recursive: true, force: true });
        }
      } catch {
        // 清理旧样本失败不影响主流程
      }
      return dir;
    } catch (error) {
      this.log.warn(`保存验证码调试样本失败: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * 识别并自动拖动滑块验证码。
   * 通过页面实际布局读取背景图/滑块图尺寸与相对 top/left，使用滑块 PNG 的 alpha 轮廓
   * 在背景原图坐标中匹配阴影缺口，再把匹配位置换算成 CSS 拖动距离。
   */
  private async handleSliderCaptcha(page: Page, seq: number): Promise<void> {
    const frame = await this.waitForCaptchaFrame(page, 10_000);
    if (!frame) {
      throw new Error('未检测到滑块验证码 iframe（可能尚未出现或页面结构已更新）');
    }
    if (seq !== this.sessionSeq) return;

    const bgLocator = frame.locator('img#captcha_verify_image, #captcha_verify_image').first();
    const slideLocator = frame
      .locator('img#captcha-verify_img_slide, #captcha-verify_img_slide')
      .first();
    await bgLocator.waitFor({ state: 'attached', timeout: 8_000 });
    await slideLocator.waitFor({ state: 'attached', timeout: 8_000 });

    // 置信度不足或滑块未复位时自动点击“刷新”换一张验证码再识别，最多 3 轮
    const maxRounds = 3;
    let dragged = false;
    for (let round = 1; round <= maxRounds && !dragged; round += 1) {
      if (seq !== this.sessionSeq) return;
      if (round > 1) {
        this.log.info(
          `识别不清晰或滑块未复位，自动点击刷新验证码后重试（第 ${round}/${maxRounds} 次）...`,
        );
        await this.refreshCaptcha(frame, page);
      }

      let bgInfo: CaptchaImageInfo | null = null;
      let slideInfo: CaptchaImageInfo | null = null;
      const loadDeadline = Date.now() + 10_000;
      while (Date.now() < loadDeadline) {
        if (seq !== this.sessionSeq) return;
        try {
          const [bg, slide] = await Promise.all([
            this.readCaptchaImageInfo(bgLocator),
            this.readCaptchaImageInfo(slideLocator),
          ]);
          bgInfo = bg;
          slideInfo = slide;
          if (
            bg.src &&
            slide.src &&
            bg.complete &&
            slide.complete &&
            bg.naturalWidth > 0 &&
            slide.naturalWidth > 0 &&
            bg.width > 0 &&
            bg.height > 0 &&
            slide.width > 0 &&
            slide.height > 0
          ) {
            break;
          }
        } catch {
          // iframe 或图片可能仍在加载/切换
        }
        await page.waitForTimeout(200).catch(() => undefined);
      }
      if (!bgInfo || !slideInfo || !bgInfo.src || !slideInfo.src) {
        throw new Error('验证码图片地址为空，可能图片尚未加载完成');
      }
      if (
        !bgInfo.complete ||
        !slideInfo.complete ||
        bgInfo.width <= 0 ||
        bgInfo.height <= 0 ||
        slideInfo.width <= 0 ||
        slideInfo.height <= 0
      ) {
        throw new Error('验证码图片尚未加载完成或尺寸无效');
      }

      const geometry: CaptchaGeometry = {
        slideTop: slideInfo.top - bgInfo.top,
        slideLeft: slideInfo.left - bgInfo.left,
        backgroundDisplayWidth: bgInfo.width,
        backgroundDisplayHeight: bgInfo.height,
        slideDisplayWidth: slideInfo.width,
        slideDisplayHeight: slideInfo.height,
        backgroundNaturalWidth: bgInfo.naturalWidth,
        backgroundNaturalHeight: bgInfo.naturalHeight,
        slideNaturalWidth: slideInfo.naturalWidth,
        slideNaturalHeight: slideInfo.naturalHeight,
      };
      if (!Number.isFinite(geometry.slideTop) || !Number.isFinite(geometry.slideLeft)) {
        throw new Error('无法计算滑块相对背景图的位置');
      }
      this.log.info(
        `滑块验证码参数: top=${geometry.slideTop.toFixed(2)}px, left=${geometry.slideLeft.toFixed(2)}px, ` +
          `背景显示=${geometry.backgroundDisplayWidth.toFixed(2)}x${geometry.backgroundDisplayHeight.toFixed(2)}, ` +
          `背景原图=${geometry.backgroundNaturalWidth}x${geometry.backgroundNaturalHeight}, ` +
          `滑块显示=${geometry.slideDisplayWidth.toFixed(2)}x${geometry.slideDisplayHeight.toFixed(2)}`,
      );

      if (geometry.slideLeft > 2) {
        if (round >= maxRounds) {
          throw new Error(
            `滑块已离开起点（left=${geometry.slideLeft.toFixed(1)}px），且刷新后仍未复位，请手动拖动`,
          );
        }
        continue;
      }

      const bgBuffer = await this.fetchCaptchaImage(
        page,
        frame.url(),
        bgInfo.src,
        bgLocator,
      );
      const slideBuffer = await this.fetchCaptchaImage(
        page,
        frame.url(),
        slideInfo.src,
        slideLocator,
      );

      const match = await this.captchaSolver.getSliderOffsetFromBuffers(
        bgBuffer,
        slideBuffer,
        geometry,
      );
      await this.saveCaptchaDebugSample({
        seq,
        bgBuffer,
        slideBuffer,
        geometry,
        match,
        reason: `round${round}`,
      });
      this.log.info(
        `滑块验证码识别完成: 目标x=${match.bestX}/${match.backgroundWidth}, 目标y=${match.bestY}, ` +
          `拖动距离=${match.offset}px, 置信度=${match.confidence.toFixed(3)}, ` +
          `次优x=${match.runnerUpX}(${match.runnerUpConfidence.toFixed(3)}), ` +
          `margin=${match.margin.toFixed(3)}, 方法=${match.method}`,
      );
      if (seq !== this.sessionSeq) return;

      const lowConfidence =
        match.confidence < MIN_CAPTCHA_CONFIDENCE ||
        match.margin < MIN_CAPTCHA_MARGIN;
      if (lowConfidence) {
        if (round >= maxRounds) {
          throw new Error(
            `识别置信度不足（置信度=${match.confidence.toFixed(3)}，与次优候选差距=${match.margin.toFixed(3)}），已自动刷新 ${maxRounds} 次仍不清晰，请手动拖动`,
          );
        }
        continue;
      }

      // 识别完成后稍作停顿，模拟人看到验证码后的反应时间
      await page.waitForTimeout(650 + Math.round(Math.random() * 900));
      if (seq !== this.sessionSeq) return;

      const dragHandle = await this.findCaptchaDragHandle(frame, slideLocator);
      const track = this.captchaSolver.generateHumanTrack(match.offset);
      const dragStartedAt = Date.now();
      await this.captchaSolver.dragSliderWithTrack(page, dragHandle, track);
      this.log.info(
        `滑块拖动完成: 轨迹点=${track.length}, 计划时长=${track[track.length - 1].t}ms, ` +
          `实际耗时=${Date.now() - dragStartedAt}ms`,
      );
      dragged = true;
      await page.waitForTimeout(1400);
      const rejection = await this.getCaptchaRejectionText(frame, page);
      if (rejection) {
        throw new Error(
          `掘金拒绝了本次自动验证（${rejection}），已停止自动重试，请手动拖动滑块或使用扫码登录`,
        );
      }
      await page.waitForTimeout(1100);
    }

    if (!dragged) {
      throw new Error('自动识别滑块失败：多次刷新后仍无法确定缺口位置，请手动拖动');
    }
  }

  /** 记录验证码校验请求/响应，便于排查风控到底收到了什么轨迹 */
  private attachCaptchaNetworkLog(context: BrowserContext): void {
    const isCaptcha = (url: string) =>
      /captcha|verify|check|slide|turing|secsdk/i.test(url);
    context.on('request', (request) => {
      if (!isCaptcha(request.url())) return;
      const body = request.postData() || '';
      this.log.info(
        `验证码请求 ${request.method()} ${request.url().slice(0, 120)} body=${body.slice(0, 600)}`,
      );
    });
    context.on('response', (response) => {
      const url = response.url();
      if (!isCaptcha(url)) return;
      void (async () => {
        try {
          const text = await response.text();
          this.log.info(
            `验证码响应 ${response.status()} ${url.slice(0, 120)} body=${text.slice(0, 600)}`,
          );
        } catch {
          // 响应体可能不可读
        }
      })();
    });
  }

  /** 点击验证码弹窗里的“刷新”按钮换一张图 */
  private async refreshCaptcha(frame: Frame, page: Page): Promise<void> {
    const candidates = [
      frame.locator('.vc-captcha-refresh').first(),
      frame.locator('.captcha-refresh').first(),
      frame.locator('text=刷新').first(),
    ];
    for (const locator of candidates) {
      try {
        if ((await locator.count()) === 0) continue;
        if (!(await locator.isVisible().catch(() => false))) continue;
        await locator.click();
        await page.waitForTimeout(900);
        return;
      } catch {
        // 尝试下一个选择器
      }
    }
  }

  /** 登录成功后保存登录态并结束浏览器会话 */
  private async completeLogin(seq: number, page: Page): Promise<void> {
    if (seq !== this.sessionSeq || this.status !== 'waiting' || this.completingLogin) return;
    const context = this.context;
    if (!context || page.isClosed()) return;
    this.completingLogin = true;
    try {
      const state = await context.storageState();
      if (seq !== this.sessionSeq) return;
      await writeStateFile(this.config.juejinStatePath, state);
      this.status = 'success';
      this.error = undefined;
      this.message = '掘金登录成功，登录状态已保存';
      this.log.info('掘金登录成功，登录状态已保存到服务器');
      // 使正在进行的自动登录/验证码任务失效
      this.sessionSeq += 1;
      await this.closeBrowser();
    } finally {
      this.completingLogin = false;
    }
  }

  private async findLoginButton(page: Page): Promise<Locator | null> {
    const exact = page.locator('button').filter({ hasText: /^\s*登\s*录\s*$/ }).first();
    if (await visibleWithin(exact, 2500)) return exact;
    const fallback = page
      .locator('button:has-text("登录")')
      .filter({ hasNotText: /密码登录|扫码登录|验证码登录|其他登录/ })
      .first();
    if (await visibleWithin(fallback, 1500)) return fallback;
    return null;
  }

  private async runAutoLogin(seq: number, page: Page): Promise<void> {
    try {
      if (!this.isPageActive(seq, page)) return;
      // 预填完成后不要立刻点击登录，留出接近真人的操作间隔
      await page.waitForTimeout(700 + Math.round(Math.random() * 900));
      if (!this.isPageActive(seq, page)) return;
      const loginButton = await this.findLoginButton(page);
      if (!loginButton) {
        this.message = '自动登录失败：未找到登录按钮，请手动点击登录或扫码登录';
        this.log.warn(this.message);
        return;
      }
      await loginButton.click();
      this.log.info('已自动点击掘金登录按钮');
      this.message = '已自动点击登录，等待掘金响应...';

      let captchaAttempts = 0;
      const maxCaptchaAttempts = 2;
      const deadline = Date.now() + 60_000;

      while (Date.now() < deadline) {
        if (!this.isPageActive(seq, page)) return;
        if (await this.isLoggedInNow(page)) {
          await this.completeLogin(seq, page);
          return;
        }

        const captchaFrame = await this.captchaFrameNow(page);
        if (captchaFrame) {
          if (this.captchaSolving) {
            await page.waitForTimeout(400).catch(() => undefined);
            continue;
          }
          if (captchaAttempts >= maxCaptchaAttempts) {
            this.message = `自动处理滑块验证码未成功（已尝试 ${maxCaptchaAttempts} 次），请在登录画面中手动拖动滑块或扫码登录`;
            this.log.warn(this.message);
            return;
          }
          captchaAttempts += 1;
          this.captchaSolving = true;
          this.message = `检测到滑块验证码，正在自动识别并拖动（第 ${captchaAttempts}/${maxCaptchaAttempts} 次）...`;
          this.log.info(this.message);
          try {
            await this.handleSliderCaptcha(page, seq);
            await page.waitForTimeout(1800);
            const stillFrame = await this.captchaFrameNow(page);
            if (stillFrame) {
              const atStart = await this.isCaptchaSliderAtStart(stillFrame);
              if (!atStart) {
                this.message =
                  '自动拖动后验证码仍未通过，滑块已停在目标位置；请手动刷新验证码或使用扫码登录';
                this.log.warn(this.message);
                return;
              }
            }
            this.message = '已自动拖动滑块，等待验证结果...';
          } catch (error) {
            this.message = `自动处理滑块验证码失败: ${(error as Error).message}。可在登录画面中手动拖动滑块`;
            this.log.warn(this.message);
            return;
          } finally {
            this.captchaSolving = false;
          }
          continue;
        }

        const errorText = await this.getLoginErrorText(page);
        if (errorText) {
          this.message = `自动登录失败：${errorText}`;
          this.log.warn(this.message);
          return;
        }
        await page.waitForTimeout(500).catch(() => undefined);
      }

      if (this.isPageActive(seq, page)) {
        this.message = '自动登录未在预期时间内完成，请检查登录画面并手动操作';
        this.log.warn(this.message);
      }
    } catch (error) {
      if (seq === this.sessionSeq && this.status === 'waiting') {
        this.message = `自动登录失败: ${(error as Error).message}`;
        this.log.warn(this.message);
      }
    }
  }

  /** 手动触发一次滑块验证码自动识别与拖动（不重复提交账号密码） */
  async solveCaptcha(): Promise<ReturnType<JuejinLoginManager['getStatus']>> {
    const page = this.page;
    if (!page || page.isClosed() || this.status !== 'waiting') {
      throw new Error('当前没有进行中的登录会话');
    }
    if (this.captchaSolving) return this.getStatus();
    this.captchaSolving = true;
    this.message = '正在识别并自动拖动滑块验证码...';
    this.log.info(this.message);
    try {
      await this.handleSliderCaptcha(page, this.sessionSeq);
      await page.waitForTimeout(1200);
      if (this.status === 'waiting' && (await this.isLoggedInNow(page))) {
        await this.completeLogin(this.sessionSeq, page);
      } else if (this.status === 'waiting') {
        this.message = '已自动拖动滑块，请查看验证结果；如仍有验证码可再次点击“自动验证滑块”或手动拖动';
      }
    } catch (error) {
      if (this.status === 'waiting') {
        this.message = `自动处理滑块验证码失败: ${(error as Error).message}`;
        this.log.warn(this.message);
      }
    } finally {
      this.captchaSolving = false;
    }
    return this.getStatus();
  }

  private async closeBrowser(): Promise<void> {
    const browser = this.browser;
    this.browser = null;
    this.context = null;
    this.page = null;
    if (browser) {
      try {
        await browser.close();
      } catch {
        // ignore
      }
    }
  }

  async cancel(): Promise<void> {
    this.sessionSeq += 1;
    this.status = 'idle';
    this.error = undefined;
    this.message = undefined;
    this.captchaSolving = false;
    this.completingLogin = false;
    this.startedAt = null;
    await this.closeBrowser();
  }

  async refresh(): Promise<void> {
    if (!this.page || this.page.isClosed()) {
      await this.start();
      return;
    }
    const page = this.page;
    const seq = ++this.sessionSeq;
    this.status = 'waiting';
    this.error = undefined;
    this.message = undefined;
    this.captchaSolving = false;
    this.lastActivityAt = Date.now();
    await page.goto(this.config.juejinLoginUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await page.waitForTimeout(800);
    const prefill = await this.prefillLogin(page);
    if (seq !== this.sessionSeq) return;
    if (
      this.config.juejinAutoLogin &&
      this.config.juejinUsername &&
      this.config.juejinPassword
    ) {
      if (prefill.account && prefill.password) {
        this.message = '已刷新登录页，正在自动登录...';
        void this.runAutoLogin(seq, page);
      } else {
        this.message = '自动登录失败：未能预填账号或密码，请检查登录页面后手动操作';
        this.log.warn(this.message);
      }
    }
  }

  async pollStatus(): Promise<ReturnType<JuejinLoginManager['getStatus']>> {
    if (this.status !== 'waiting') {
      return this.getStatus();
    }
    const page = this.page;
    const context = this.context;
    if (!page || page.isClosed() || !context) {
      this.status = 'failed';
      this.error = this.error || '登录页面已关闭，请重新开始';
      return this.getStatus();
    }
    try {
      let loggedIn = false;
      if (await hasAvatar(page)) {
        loggedIn = true;
      } else {
        const cookies = await context.cookies([HOME_URL]);
        const candidate = cookies.some(
          (cookie) => LOGIN_COOKIE_NAMES.has(cookie.name) && cookie.value.length > 8,
        );
        if (candidate) {
          // 用同一 context 新开页面校验，避免打断当前登录页
          const checkPage = await context.newPage();
          try {
            await checkPage.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 15_000 });
            loggedIn = await visibleWithin(checkPage.locator('.avatar-wrapper'), 6000);
          } catch {
            loggedIn = false;
          } finally {
            await checkPage.close().catch(() => undefined);
          }
        }
      }
      if (loggedIn) {
        await this.completeLogin(this.sessionSeq, page);
      }
    } catch (error) {
      this.log.warn(`检查掘金登录状态失败: ${(error as Error).message}`);
    }
    return this.getStatus();
  }

  async screenshot(): Promise<Buffer | null> {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    try {
      this.lastActivityAt = Date.now();
      return await page.screenshot({ type: 'png', fullPage: false });
    } catch {
      return null;
    }
  }

  private async ensurePage(): Promise<Page> {
    const page = this.page;
    if (!page || page.isClosed()) {
      throw new Error('登录会话已结束，请重新开始登录');
    }
    return page;
  }

  async click(x: number, y: number): Promise<void> {
    const page = await this.ensurePage();
    const cx = Math.max(0, Math.min(1280, Number(x) || 0));
    const cy = Math.max(0, Math.min(900, Number(y) || 0));
    await page.mouse.click(cx, cy);
    this.lastActivityAt = Date.now();
  }

  async drag(pointsRaw: unknown): Promise<void> {
    const page = await this.ensurePage();
    if (!Array.isArray(pointsRaw)) {
      throw new Error('拖动轨迹格式不正确');
    }
    const points = pointsRaw.slice(0, 300).map((item) => {
      const raw = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const x = Math.max(0, Math.min(1280, Number(raw.x) || 0));
      const y = Math.max(0, Math.min(900, Number(raw.y) || 0));
      const tRaw = Number(raw.t);
      const t = Number.isFinite(tRaw) ? Math.max(0, Math.min(10_000, tRaw)) : undefined;
      return { x, y, t };
    });
    if (points.length === 0) throw new Error('拖动轨迹为空');
    await page.mouse.move(points[0].x, points[0].y);
    await page.mouse.down();
    try {
      let previousT = points[0].t ?? 0;
      for (let i = 1; i < points.length; i += 1) {
        const point = points[i];
        await page.mouse.move(point.x, point.y);
        const delta = point.t !== undefined ? point.t - previousT : 8;
        const wait = Math.min(Math.max(delta, 0), 50);
        if (wait > 0) await page.waitForTimeout(wait);
        previousT = point.t ?? previousT + 8;
      }
    } finally {
      await page.mouse.up().catch(() => undefined);
    }
    this.lastActivityAt = Date.now();
  }

  async typeText(text: string): Promise<void> {
    const page = await this.ensurePage();
    await page.keyboard.type(String(text ?? '').slice(0, 500), { delay: 30 });
    this.lastActivityAt = Date.now();
  }

  async pressKey(key: string): Promise<void> {
    const page = await this.ensurePage();
    const allowed = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp']);
    if (!allowed.has(key)) throw new Error('不支持的按键');
    await page.keyboard.press(key);
    this.lastActivityAt = Date.now();
  }

  async scroll(deltaY: number): Promise<void> {
    const page = await this.ensurePage();
    await page.mouse.wheel(0, Number(deltaY) || 0);
    this.lastActivityAt = Date.now();
  }

  async importState(stateJson: unknown): Promise<void> {
    const state = normalizeLoginState(stateJson);
    await writeStateFile(this.config.juejinStatePath, state);
    this.sessionSeq += 1;
    await this.closeBrowser();
    this.status = 'idle';
    this.error = undefined;
    this.message = undefined;
    this.captchaSolving = false;
    this.startedAt = null;
    this.log.info('已导入掘金登录状态');
  }

  async checkStoredLogin(): Promise<StoredLoginCheck> {
    if (!(await this.hasStateFile())) {
      return { loggedIn: false, message: '尚未保存掘金登录状态，请先完成扫码登录' };
    }
    let browser: Browser | null = null;
    try {
      browser = await launchBrowser(this.config);
      const context = await newSessionContext(browser, this.config.juejinStatePath);
      const page = await context.newPage();
      await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const ok = await visibleWithin(page.locator('.avatar-wrapper'), 10_000);
      return {
        loggedIn: ok,
        message: ok ? '掘金登录状态有效' : '掘金登录状态已失效，请重新登录',
      };
    } catch (error) {
      return {
        loggedIn: false,
        message: `检查登录状态失败: ${(error as Error).message}`,
      };
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }

  async shutdown(): Promise<void> {
    await this.closeBrowser();
  }
}

// ---------------------------------------------------------------------------
// 发布器
// ---------------------------------------------------------------------------

export interface PublishImage {
  src: string;
  absPath: string;
  alt: string;
}

export interface PublishPayload {
  title: string;
  markdown: string;
  images: PublishImage[];
  category: string;
  tags: string[];
  summary: string;
  coverAbsPath?: string | null;
  mode: 'draft' | 'publish';
}

export type StepStatus = 'running' | 'done' | 'error';

export interface StepUpdate {
  key: string;
  label: string;
  status: StepStatus;
  message?: string;
}

export interface PublishHooks {
  step(update: StepUpdate): void;
  log(message: string): void;
}

export interface PublishResult {
  mode: 'draft' | 'publish';
  url?: string;
  articleId?: string;
  message: string;
  localImagesUploaded: number;
}

export class JuejinPublisher {
  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
  ) {}

  private async saveFailureScreenshot(page: Page | null): Promise<string | null> {
    if (!page || page.isClosed()) return null;
    try {
      await fs.mkdir(this.config.screenshotsDir, { recursive: true, mode: 0o700 });
      const file = path.join(
        this.config.screenshotsDir,
        `publish-fail-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`,
      );
      await page.screenshot({ path: file, fullPage: false });
      return file;
    } catch {
      return null;
    }
  }

  async publish(payload: PublishPayload, hooks: PublishHooks): Promise<PublishResult> {
    let browser: Browser | null = null;
    let page: Page | null = null;

    try {
      hooks.step({ key: 'check_login', label: '校验掘金登录状态', status: 'running' });
      try {
        await fs.access(this.config.juejinStatePath);
      } catch {
        throw new Error('尚未保存掘金登录状态，请先在页面中完成扫码登录');
      }
      browser = await launchBrowser(this.config);
      const context = await newSessionContext(browser, this.config.juejinStatePath);
      page = await context.newPage();
      await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const loggedIn = await visibleWithin(page.locator('.avatar-wrapper'), 12_000);
      if (!loggedIn) {
        throw new Error('掘金登录状态已失效，请回到页面重新扫码登录');
      }
      hooks.step({ key: 'check_login', label: '校验掘金登录状态', status: 'done' });

      hooks.step({ key: 'open_editor', label: '打开掘金编辑器', status: 'running' });
      await page.goto(this.config.juejinEditorUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      const titleSelector =
        '.title-input, input[placeholder*="标题"], input[placeholder="请输入文章标题"]';
      await page.locator(titleSelector).first().waitFor({ state: 'visible', timeout: 30_000 });
      await page.waitForTimeout(1000);
      const editorReady = await page
        .waitForFunction(
          () => {
            const cm = document.querySelector('.CodeMirror') as unknown as {
              CodeMirror?: unknown;
            } | null;
            return Boolean(cm?.CodeMirror) || Boolean(document.querySelector('textarea'));
          },
          undefined,
          { timeout: 30_000 },
        )
        .then(() => true)
        .catch(() => false);
      if (!editorReady) throw new Error('未找到掘金 Markdown 编辑器（页面结构可能已更新）');
      hooks.step({ key: 'open_editor', label: '打开掘金编辑器', status: 'done' });

      hooks.step({ key: 'fill_title', label: '填写文章标题', status: 'running' });
      await page.locator(titleSelector).first().fill(payload.title);
      hooks.step({ key: 'fill_title', label: '填写文章标题', status: 'done' });

      let content = payload.markdown;
      let uploadedCount = 0;
      if (payload.images.length > 0) {
        hooks.step({
          key: 'upload_images',
          label: `上传本地图片（${payload.images.length} 张）`,
          status: 'running',
        });
        content = await this.uploadImages(page, payload.images, content, hooks);
        uploadedCount = payload.images.length;
        hooks.step({
          key: 'upload_images',
          label: `上传本地图片（${payload.images.length} 张）`,
          status: 'done',
          message: '图片已上传并替换为掘金地址',
        });
      }

      hooks.step({ key: 'fill_content', label: '填入文章正文', status: 'running' });
      await this.setEditorContent(page, content);
      await page.waitForTimeout(2000);
      const editorContent = await this.getEditorContent(page);
      if (editorContent.trim().length === 0) {
        throw new Error('文章正文写入编辑器后为空');
      }
      hooks.step({ key: 'fill_content', label: '填入文章正文', status: 'done' });

      if (payload.mode === 'draft') {
        hooks.step({ key: 'save_draft', label: '保存草稿', status: 'running' });
        await this.saveDraft(page, hooks);
        hooks.step({ key: 'save_draft', label: '保存草稿', status: 'done' });
        return {
          mode: 'draft',
          url: 'https://juejin.cn/editor/drafts',
          message: '草稿已保存到掘金草稿箱',
          localImagesUploaded: uploadedCount,
        };
      }

      hooks.step({ key: 'fill_metadata', label: '填写分类、标签、摘要', status: 'running' });
      const dialog = await this.openPublishDialog(page);
      await this.fillMetadata(dialog, page, payload, hooks);
      hooks.step({ key: 'fill_metadata', label: '填写分类、标签、摘要', status: 'done' });

      hooks.step({ key: 'publish', label: '提交发布', status: 'running' });
      const result = await this.submitPublish(page, dialog, hooks);
      hooks.step({ key: 'publish', label: '提交发布', status: 'done', message: result.message });
      return { ...result, localImagesUploaded: uploadedCount };
    } catch (error) {
      const message = (error as Error).message || String(error);
      const shot = await this.saveFailureScreenshot(page);
      const suffix = shot ? `（失败截图：${shot}）` : '';
      this.log.error(`发布失败: ${message}`);
      throw new Error(`${message}${suffix}`);
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }

  private async getEditorContent(page: Page): Promise<string> {
    return page.evaluate(() => {
      const cmEl = document.querySelector('.CodeMirror') as unknown as {
        CodeMirror?: { getValue(): string };
      } | null;
      if (cmEl?.CodeMirror) return cmEl.CodeMirror.getValue();
      const textarea = document.querySelector('textarea') as HTMLTextAreaElement | null;
      return textarea?.value ?? '';
    });
  }

  private async setEditorContent(page: Page, content: string): Promise<void> {
    const ok = await page.evaluate((value) => {
      const cmEl = document.querySelector('.CodeMirror') as unknown as {
        CodeMirror?: { setValue(value: string): void };
      } | null;
      if (cmEl?.CodeMirror) {
        cmEl.CodeMirror.setValue(value);
        return true;
      }
      const textarea = document.querySelector('textarea') as HTMLTextAreaElement | null;
      if (textarea) {
        textarea.value = value;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      return false;
    }, content);
    if (!ok) throw new Error('无法写入掘金编辑器');
  }

  private async uploadImages(
    page: Page,
    images: PublishImage[],
    content: string,
    hooks: PublishHooks,
  ): Promise<string> {
    const paths = images.map((image) => image.absPath);
    for (const absPath of paths) {
      try {
        await fs.access(absPath);
      } catch {
        throw new Error(`本地图片不存在: ${absPath}`);
      }
    }

    const toolbar = page.locator('.bytemd-toolbar-icon[bytemd-tippy-path="5"]').first();
    let fileInput = page.locator('input[type="file"][accept*="image"]').first();
    if ((await toolbar.count()) > 0) {
      hooks.log('点击编辑器上传图片按钮');
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 15_000 }),
        toolbar.click(),
      ]);
      await chooser.setFiles(paths);
    } else if ((await fileInput.count()) > 0) {
      hooks.log('通过图片文件输入框上传');
      await fileInput.setInputFiles(paths);
    } else {
      throw new Error('未找到掘金编辑器的图片上传入口（页面结构可能已更新）');
    }

    hooks.log(`已选择 ${paths.length} 张图片，等待掘金上传完成...`);
    const deadline = Date.now() + 120_000;
    let urls: string[] = [];
    while (Date.now() < deadline) {
      const current = await this.getEditorContent(page);
      urls = Array.from(
        current.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g),
        (match) => match[1],
      );
      if (urls.length >= images.length) break;
      await page.waitForTimeout(1000);
    }
    if (urls.length < images.length) {
      throw new Error(
        `图片上传超时：期望 ${images.length} 张，编辑器中仅检测到 ${urls.length} 张`,
      );
    }
    const uploadedUrls = urls.slice(-images.length);

    let index = 0;
    let replaced = 0;
    const updated = content.replace(
      /(!\[[^\]]*\]\()([^)\s]+)(\))/g,
      (match, prefix: string, src: string, suffix: string) => {
        if (/^(https?:)?\/\//i.test(src) || /^(data|blob):/i.test(src)) return match;
        const url = uploadedUrls[index];
        if (!url) return match;
        index += 1;
        replaced += 1;
        return `${prefix}${url}${suffix}`;
      },
    );
    if (replaced < images.length) {
      throw new Error(`图片地址替换数量不匹配：${replaced}/${images.length}`);
    }
    return updated;
  }

  private async saveDraft(page: Page, hooks: PublishHooks): Promise<void> {
    const candidates = [
      '.xitu-btn.btn-drafts.with-padding.xitu-btn-outline',
      '.btn-drafts',
      'button:has-text("保存草稿")',
      'button:has-text("存草稿")',
    ];
    let clicked = false;
    for (const selector of candidates) {
      const locator = page.locator(selector).first();
      if ((await locator.count()) > 0 && (await locator.isVisible().catch(() => false))) {
        hooks.log(`点击保存草稿: ${selector}`);
        await locator.click();
        clicked = true;
        break;
      }
    }
    if (!clicked) throw new Error('未找到掘金编辑器的保存草稿按钮');
    await page.waitForTimeout(3000);
    const toast = await visibleWithin(
      page.locator('text=/保存成功|已保存|草稿已保存/'),
      5000,
    );
    if (toast) hooks.log('页面提示保存成功');
  }

  private async openPublishDialog(page: Page) {
    const candidates = [
      '.publish-btn',
      'button:has-text("发布文章")',
      'button:has-text("发布")',
      '.xitu-btn:has-text("发布")',
    ];
    let clicked = false;
    for (const selector of candidates) {
      const locator = page
        .locator(selector)
        .filter({ hasNotText: /草稿|定时/ })
        .first();
      if ((await locator.count()) > 0 && (await locator.isVisible().catch(() => false))) {
        await locator.click();
        clicked = true;
        break;
      }
    }
    if (!clicked) throw new Error('未找到掘金编辑器的发布按钮');

    const categoryHint = page.getByText('文章分类', { exact: false }).first();
    try {
      await categoryHint.waitFor({ state: 'visible', timeout: 15_000 });
    } catch {
      throw new Error('点击发布后未出现发布设置弹窗（页面结构可能已更新）');
    }
    const dialog = page
      .locator('.publish-modal, .publish-dialog, [role="dialog"], .modal')
      .filter({ hasText: '文章分类' })
      .first();
    if ((await dialog.count()) > 0 && (await dialog.isVisible().catch(() => false))) {
      return dialog;
    }
    return page.locator('body');
  }

  private async fillMetadata(
    dialog: ReturnType<Page['locator']>,
    page: Page,
    payload: PublishPayload,
    hooks: PublishHooks,
  ): Promise<void> {
    // 文章分类
    let categorySet = false;
    const selects = dialog.locator('select');
    if ((await selects.count()) > 0) {
      const select = selects.first();
      try {
        await select.selectOption({ label: payload.category });
        categorySet = true;
      } catch {
        try {
          await select.selectOption({ value: payload.category });
          categorySet = true;
        } catch {
          // fall through
        }
      }
    }
    if (!categorySet) {
      try {
        const directOption = dialog.getByText(payload.category, { exact: true }).first();
        if (await visibleWithin(directOption, 1000)) {
          await directOption.click();
          categorySet = true;
        }
      } catch {
        // try opening dropdown
      }
    }
    if (!categorySet) {
      try {
        const label = dialog.getByText('文章分类', { exact: false }).first();
        const parent = label.locator('xpath=ancestor::*[self::div or self::section][1]');
        const trigger = parent
          .locator('.byte-select, .arco-select, [role="combobox"], [class*="select"]')
          .first();
        if ((await trigger.count()) > 0) {
          await trigger.click({ timeout: 3000 });
        } else {
          await label.click({ timeout: 3000 });
        }
        const option = page.getByText(payload.category, { exact: true }).last();
        await option.waitFor({ state: 'visible', timeout: 5000 });
        await option.click();
        categorySet = true;
      } catch {
        categorySet = false;
      }
    }
    if (!categorySet) {
      try {
        const trigger = dialog
          .getByText(/请选择.*分类|选择分类/, { exact: false })
          .last();
        await trigger.click({ timeout: 3000 });
        const option = page.getByText(payload.category, { exact: true }).last();
        await option.waitFor({ state: 'visible', timeout: 5000 });
        await option.click();
        categorySet = true;
      } catch {
        categorySet = false;
      }
    }
    hooks.log(categorySet ? `文章分类已选择: ${payload.category}` : `未能自动选择文章分类: ${payload.category}`);

    // 文章标签
    let tagsAdded = 0;
    const tagInput = dialog
      .locator('input[placeholder*="标签"], input[placeholder*="回车"], .tag-input input')
      .first();
    if ((await tagInput.count()) > 0 && (await tagInput.isVisible().catch(() => false))) {
      for (const tag of payload.tags.slice(0, 5)) {
        await tagInput.click();
        await tagInput.fill(tag);
        await page.waitForTimeout(200);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(400);
        tagsAdded += 1;
      }
    }
    hooks.log(`文章标签已添加 ${tagsAdded}/${payload.tags.length} 个`);

    // 摘要
    let summarySet = false;
    const summaryInput = dialog
      .locator('textarea[placeholder*="摘要"], textarea[placeholder*="简介"], textarea')
      .first();
    if ((await summaryInput.count()) > 0 && (await summaryInput.isVisible().catch(() => false))) {
      await summaryInput.fill(payload.summary);
      summarySet = true;
    }
    hooks.log(summarySet ? '文章摘要已填写' : '未找到文章摘要输入框');

    // 封面（可选）
    if (payload.coverAbsPath) {
      try {
        const coverInput = dialog.locator('input[type="file"]').first();
        if ((await coverInput.count()) > 0) {
          await coverInput.setInputFiles(payload.coverAbsPath);
          hooks.log('封面图片已选择');
          await page.waitForTimeout(1500);
        }
      } catch (error) {
        hooks.log(`封面设置失败（继续发布）: ${(error as Error).message}`);
      }
    }

    if (!tagsAdded) {
      hooks.log('警告：未能自动添加标签，可能需要在弹窗中手动补充');
    }
    if (!summarySet) {
      hooks.log('警告：未能自动填写摘要，掘金可能要求手动补充');
    }
  }

  private async submitPublish(
    page: Page,
    dialog: ReturnType<Page['locator']>,
    hooks: PublishHooks,
  ): Promise<PublishResult> {
    const buttons = dialog
      .locator('button')
      .filter({ hasText: /^(确认发布|发布文章|发布|确定)$/ })
      .filter({ hasNotText: /草稿|取消|定时/ });
    const count = await buttons.count();
    if (count === 0) throw new Error('未找到弹窗中的确认发布按钮');
    const confirmButton = buttons.last();
    if (!(await confirmButton.isVisible().catch(() => false))) {
      throw new Error('确认发布按钮不可见（可能缺少必填项）');
    }

    const responsePromise = page
      .waitForResponse(
        (response) =>
          /api\.juejin\.cn\/content_api\/v1\/article\//.test(response.url()) &&
          /publish/.test(response.url()),
        { timeout: 60_000 },
      )
      .catch(() => null);

    await confirmButton.click();
    const response = await responsePromise;
    if (response) {
      let data: Record<string, unknown> = {};
      try {
        data = (await response.json()) as Record<string, unknown>;
      } catch {
        // ignore parse errors
      }
      if (typeof data.err_no === 'number' && data.err_no !== 0) {
        throw new Error(
          `掘金返回错误: ${String(data.err_msg || data.message || data.err_no)}`,
        );
      }
      const payload = (data.data ?? {}) as Record<string, unknown>;
      const articleId = String(
        payload.article_id ?? payload.id ?? data.article_id ?? '',
      );
      const url = articleId ? `https://juejin.cn/post/${articleId}` : undefined;
      hooks.log(`发布接口返回成功${articleId ? `，文章 ID: ${articleId}` : ''}`);
      await page.waitForTimeout(1500);
      return {
        mode: 'publish',
        articleId: articleId || undefined,
        url,
        message: '文章已提交发布',
        localImagesUploaded: 0,
      };
    }

    // 没有捕获到网络响应时，根据页面状态判断是否成功
    await page.waitForTimeout(3000);
    const dialogVisible = await dialog.isVisible().catch(() => false);
    const successToast = await visibleWithin(page.locator('text=/发布成功|提交成功/'), 2000);
    if (successToast || !dialogVisible) {
      return {
        mode: 'publish',
        message: '文章已提交发布（未捕获到接口返回，请到掘金确认）',
        localImagesUploaded: 0,
      };
    }
    throw new Error('发布超时，未捕获到掘金发布接口响应，请检查弹窗中的必填项');
  }
}
