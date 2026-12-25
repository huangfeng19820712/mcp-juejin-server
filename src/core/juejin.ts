import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from 'playwright';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
import type { AppConfig } from '../server/config.js';
import type { Logger } from '../server/log.js';

const LOGIN_URL = 'https://juejin.cn/login';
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

async function launchBrowser(config: AppConfig): Promise<Browser> {
  return chromium.launch({
    headless: config.playwrightHeadless,
    args: BROWSER_ARGS,
    slowMo: 20,
  });
}

async function newSessionContext(
  browser: Browser,
  storageStatePath?: string,
): Promise<BrowserContext> {
  const options: Parameters<Browser['newContext']>[0] = {
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  };
  if (storageStatePath) {
    options.storageState = storageStatePath;
  }
  return browser.newContext(options);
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
  private startedAt: number | null = null;
  private lastActivityAt: number | null = null;
  /** 每次 start/cancel 递增，用于识别已被取消的过期启动流程 */
  private sessionSeq = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
  ) {}

  getStatus(): {
    active: boolean;
    status: string;
    error?: string;
    startedAt: string | null;
    hasStateFile: boolean;
  } {
    return {
      active: Boolean(this.page && !this.page.isClosed()),
      status: this.status,
      error: this.error,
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
      page.on('close', () => {
        if (this.status === 'waiting' && this.page === page) {
          this.status = 'failed';
          this.error = '登录页面已被关闭';
        }
      });
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForTimeout(1500);
      if (seq !== this.sessionSeq) {
        await this.closeBrowser();
        return this.getStatus();
      }
      await this.prefillLogin(page);
      if (seq !== this.sessionSeq) {
        await this.closeBrowser();
        return this.getStatus();
      }
      this.log.info('已打开掘金登录页，等待用户扫码或输入验证码');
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
  private async prefillLogin(page: Page): Promise<void> {
    const username = this.config.juejinUsername;
    const password = this.config.juejinPassword;
    if (!username && !password) return;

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
          }
        }
        const passwordInput = page
          .locator('input[name="loginPassword"], input[type="password"]')
          .first();
        if (await visibleWithin(passwordInput, 2500)) {
          await passwordInput.fill(password);
          filledPassword = true;
        }
      } catch (error) {
        this.log.warn(`预填掘金登录表单失败: ${(error as Error).message}`);
      }
      if (filledAccount || filledPassword) {
        this.log.info('已预填掘金登录账号/密码，请在登录画面中完成登录（如有验证码请按提示操作）');
      }
      if (this.config.juejinAutoLogin && filledAccount && filledPassword) {
        try {
          const loginButton = page
            .locator('button')
            .filter({ hasText: /^登录$/ })
            .first();
          if (await visibleWithin(loginButton, 1500)) {
            await loginButton.click();
            await page.waitForTimeout(1200);
            this.log.info('已自动点击掘金登录按钮，如出现验证码请在画面中操作');
          }
        } catch (error) {
          this.log.warn(`自动点击掘金登录按钮失败: ${(error as Error).message}`);
        }
      }
      return;
    }

    if (username) {
      try {
        const input = page
          .locator('input[name="mobile"], input[placeholder*="手机号"], input[type="text"]')
          .first();
        if (await visibleWithin(input, 2000)) {
          await input.fill(username);
          this.log.info('已预填掘金账号，请在登录画面中获取验证码或扫码登录');
        }
      } catch (error) {
        this.log.warn(`预填掘金账号失败: ${(error as Error).message}`);
      }
    }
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
    this.startedAt = null;
    await this.closeBrowser();
  }

  async refresh(): Promise<void> {
    if (!this.page || this.page.isClosed()) {
      await this.start();
      return;
    }
    this.status = 'waiting';
    this.error = undefined;
    this.lastActivityAt = Date.now();
    await this.page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await this.page.waitForTimeout(800);
    await this.prefillLogin(this.page);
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
        const state = await context.storageState();
        await writeStateFile(this.config.juejinStatePath, state);
        this.status = 'success';
        this.error = undefined;
        this.log.info('掘金登录成功，登录状态已保存到服务器');
        await this.closeBrowser();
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
    if (!stateJson || typeof stateJson !== 'object') {
      throw new Error('登录状态文件格式不正确');
    }
    const state = stateJson as Partial<StorageState>;
    if (!Array.isArray(state.cookies) || !Array.isArray(state.origins)) {
      throw new Error('登录状态文件缺少 cookies / origins 字段');
    }
    await writeStateFile(this.config.juejinStatePath, state as StorageState);
    await this.closeBrowser();
    this.status = 'idle';
    this.error = undefined;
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
