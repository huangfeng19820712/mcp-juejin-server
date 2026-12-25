import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  decryptSecret,
  isPasswordHashFormat,
  loadKeyFromFile,
} from './credentials.js';

/** 项目根目录（src/server 或 build/server 的上两级） */
export const APP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

dotenv.config({ path: path.join(APP_ROOT, '.env') });
if (process.env.CONFIG_FILE) {
  dotenv.config({ path: process.env.CONFIG_FILE });
}

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  screenshotsDir: string;
  captchaSamplesDir: string;
  dbPath: string;
  juejinStatePath: string;

  blogRepoDir: string;
  blogBranch: string;
  blogGitSync: boolean;
  blogSyncTtlMs: number;

  appPassword: string;
  sessionSecret: string;
  sessionTtlHours: number;
  cookieSecure: boolean;

  llmBaseUrl: string;
  llmModel: string;
  llmApiKey: string;
  llmApiKeyFile: string;
  llmTimeoutMs: number;

  juejinUsername: string;
  juejinPassword: string;
  juejinAutoLogin: boolean;
  playwrightHeadless: boolean;
  juejinLoginUrl: string;
  juejinEditorUrl: string;

  logLevel: 'debug' | 'info' | 'warn' | 'error';
  webDistDir: string;
}

function envString(name: string, fallback = ''): string {
  return (process.env[name] ?? fallback).trim();
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

export function loadConfig(): AppConfig {
  const dataDir = path.resolve(envString('DATA_DIR', path.join(APP_ROOT, 'data')));
  const blogRepoDir = path.resolve(
    envString('BLOG_REPO_DIR', path.join(APP_ROOT, 'data', 'blog')),
  );
  const appPassword = envString('APP_PASSWORD');
  const sessionSecret = envString('SESSION_SECRET');
  const credentialKeyFile = envString(
    'CREDENTIAL_KEY_FILE',
    '/etc/blog-publisher/credential.key',
  );

  if (!appPassword || appPassword === 'change-me') {
    throw new Error('APP_PASSWORD 未配置，请在环境变量或 .env 中设置登录密码或 scrypt 哈希');
  }
  if (appPassword.startsWith('scrypt$') && !isPasswordHashFormat(appPassword)) {
    throw new Error(
      'APP_PASSWORD 的 scrypt 哈希格式不正确，请重新运行 `node build/scripts/credential.js hash-password` 生成',
    );
  }
  if (!sessionSecret || sessionSecret === 'change-me-to-a-random-32-byte-hex') {
    throw new Error('SESSION_SECRET 未配置，请用 `openssl rand -hex 32` 生成后填入环境变量');
  }
  if (sessionSecret.length < 16) {
    throw new Error('SESSION_SECRET 长度至少 16 位');
  }

  let credentialKey: Buffer | null = null;
  const decryptIfNeeded = (name: string, raw: string): string => {
    if (!raw.startsWith('enc:v1:')) return raw;
    try {
      credentialKey ??= loadKeyFromFile(credentialKeyFile);
      return decryptSecret(raw, credentialKey);
    } catch (error) {
      throw new Error(
        `环境变量 ${name} 解密失败，请检查 CREDENTIAL_KEY_FILE（${credentialKeyFile}）是否与加密时使用的密钥一致: ${(error as Error).message}`,
      );
    }
  };
  const juejinUsername = decryptIfNeeded('JUEJIN_USERNAME', envString('JUEJIN_USERNAME'));
  const juejinPassword = decryptIfNeeded('JUEJIN_PASSWORD', envString('JUEJIN_PASSWORD'));

  const logLevelRaw = envString('LOG_LEVEL', 'info');
  const logLevel = (['debug', 'info', 'warn', 'error'] as const).includes(
    logLevelRaw as never,
  )
    ? (logLevelRaw as AppConfig['logLevel'])
    : 'info';

  return {
    host: envString('HOST', '0.0.0.0'),
    port: envInt('PORT', 3000),
    dataDir,
    screenshotsDir: path.join(dataDir, 'screenshots'),
    captchaSamplesDir: path.join(dataDir, 'captcha-samples'),
    dbPath: path.join(dataDir, 'app.sqlite'),
    juejinStatePath: path.join(dataDir, 'juejin-state.json'),

    blogRepoDir,
    blogBranch: envString('BLOG_BRANCH', 'main') || 'main',
    blogGitSync: envBool('BLOG_GIT_SYNC', false),
    blogSyncTtlMs: envInt('BLOG_SYNC_TTL_MS', 30_000),

    appPassword,
    sessionSecret,
    sessionTtlHours: envInt('SESSION_TTL_HOURS', 168),
    cookieSecure: envBool('COOKIE_SECURE', false),

    llmBaseUrl: envString('LLM_BASE_URL', 'http://127.0.0.1:8080/v1').replace(/\/+$/, ''),
    llmModel: envString('LLM_MODEL', 'qwen4-35b-a3b'),
    llmApiKey: envString('LLM_API_KEY'),
    llmApiKeyFile: envString('LLM_API_KEY_FILE'),
    llmTimeoutMs: envInt('LLM_TIMEOUT_MS', 120_000),

    juejinUsername,
    juejinPassword,
    juejinAutoLogin: envBool('JUEJIN_AUTO_LOGIN', true),
    playwrightHeadless: envBool('PLAYWRIGHT_HEADLESS', true),
    juejinLoginUrl: envString('JUEJIN_LOGIN_URL', 'https://juejin.cn/login'),
    juejinEditorUrl: envString('JUEJIN_EDITOR_URL', 'https://juejin.cn/editor/drafts/new'),

    logLevel,
    webDistDir: path.join(APP_ROOT, 'web', 'dist'),
  };
}

export async function ensureRuntimeDirs(config: AppConfig): Promise<void> {
  await fs.promises.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(config.screenshotsDir, { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(config.captchaSamplesDir, { recursive: true, mode: 0o700 });
}
