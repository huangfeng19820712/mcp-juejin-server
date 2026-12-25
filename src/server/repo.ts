import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AppConfig } from './config.js';
import type { Logger } from './log.js';
import { HttpError } from './errors.js';

const execFileAsync = promisify(execFile);

const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown']);
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export interface RepoFile {
  path: string;
  title: string;
  size: number;
  mtimeMs: number;
}

export interface RepoStatus {
  repoDir: string;
  branch: string;
  isGitRepo: boolean;
  gitSyncEnabled: boolean;
  commit: string | null;
  commitSubject: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
}

export interface SyncResult {
  ok: boolean;
  skipped?: boolean;
  message: string;
  status: RepoStatus;
}

function quickTitle(raw: string, relPath: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (fm) {
    const line = /^title:\s*(.+?)\s*$/m.exec(fm[1]);
    if (line) {
      const value = line[1].trim().replace(/^['"]|['"]$/g, '');
      if (value) return value;
    }
  }
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const h1 = /^\s*#\s+(.+?)\s*$/m.exec(body);
  if (h1) return h1[1].replace(/\s+#+\s*$/, '').trim();
  return path.posix.basename(relPath, path.posix.extname(relPath));
}

export class RepoService {
  private rootReal = '';
  /** 当 BLOG_REPO_DIR 是某个 Git 仓库的子目录时，记录 Git 仓库根目录用于同步 */
  private gitRoot = '';
  private isGit = false;
  private lastSyncAt = 0;
  private lastSyncError: string | null = null;
  private commit: string | null = null;
  private commitSubject: string | null = null;
  private syncPromise: Promise<SyncResult> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
  ) {}

  async init(): Promise<void> {
    try {
      this.rootReal = await fs.realpath(this.config.blogRepoDir);
      const stat = await fs.stat(this.rootReal);
      if (!stat.isDirectory()) {
        throw new Error('不是目录');
      }
    } catch (error) {
      throw new Error(
        `博客仓库目录不可用 (${this.config.blogRepoDir}): ${(error as Error).message}`,
      );
    }
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', this.rootReal, 'rev-parse', '--show-toplevel'],
        { timeout: 5000 },
      );
      const top = (stdout || '').trim();
      if (top) {
        this.gitRoot = await fs.realpath(top);
        this.isGit = true;
        await this.refreshGitInfo();
      }
    } catch {
      this.isGit = false;
      this.gitRoot = '';
    }
  }

  getRootReal(): string {
    return this.rootReal;
  }

  private async refreshGitInfo(): Promise<void> {
    if (!this.isGit) return;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', this.gitRoot, 'log', '-1', '--format=%h%x00%s'],
        { timeout: 5000 },
      );
      const [hash, subject] = stdout.trim().split('\0');
      this.commit = hash || null;
      this.commitSubject = subject || null;
    } catch (error) {
      this.log.debug(`读取 git 信息失败: ${(error as Error).message}`);
    }
  }

  status(): RepoStatus {
    return {
      repoDir: this.config.blogRepoDir,
      branch: this.config.blogBranch,
      isGitRepo: this.isGit,
      gitSyncEnabled: this.config.blogGitSync,
      commit: this.commit,
      commitSubject: this.commitSubject,
      lastSyncAt: this.lastSyncAt ? new Date(this.lastSyncAt).toISOString() : null,
      lastSyncError: this.lastSyncError,
    };
  }

  /** 从远端拉取最新提交；服务器副本视为只读，使用 fetch + reset --hard 与远端保持一致 */
  async sync(force = false): Promise<SyncResult> {
    if (!this.isGit || !this.config.blogGitSync) {
      return {
        ok: true,
        skipped: true,
        message: '未启用 Git 自动同步，直接读取本地目录',
        status: this.status(),
      };
    }
    if (!force && this.lastSyncAt && Date.now() - this.lastSyncAt < this.config.blogSyncTtlMs) {
      return {
        ok: !this.lastSyncError,
        skipped: true,
        message: this.lastSyncError || '同步结果仍在缓存期内',
        status: this.status(),
      };
    }
    if (this.syncPromise) {
      return this.syncPromise;
    }
    this.syncPromise = this.doSync().finally(() => {
      this.syncPromise = null;
    });
    return this.syncPromise;
  }

  private async doSync(): Promise<SyncResult> {
    this.lastSyncAt = Date.now();
    const before = this.commit;
    try {
      const branch = this.config.blogBranch;
      await execFileAsync(
        'git',
        ['-C', this.gitRoot, 'fetch', '--prune', 'origin', branch],
        { timeout: 30_000 },
      );
      await execFileAsync(
        'git',
        ['-C', this.gitRoot, 'reset', '--hard', 'FETCH_HEAD'],
        { timeout: 30_000 },
      );
      this.lastSyncError = null;
      await this.refreshGitInfo();
      const summary =
        before && this.commit && before === this.commit
          ? '已是最新'
          : `已同步到 ${this.commit || '最新提交'}${this.commitSubject ? `：${this.commitSubject}` : ''}`;
      this.log.info(`博客仓库同步完成: ${summary}`);
      return { ok: true, message: summary, status: this.status() };
    } catch (error) {
      const err = error as Error & { stderr?: string };
      const message = (err.stderr || err.message || '未知错误').trim().split('\n').slice(-2).join(' ');
      this.lastSyncError = message;
      this.log.warn(`博客仓库同步失败（继续使用本地文件）: ${message}`);
      return { ok: false, message, status: this.status() };
    }
  }

  /** 校验并解析仓库内相对路径，防止目录穿越和符号链接逃逸 */
  async safeResolve(relPath: string): Promise<{ relPath: string; absPath: string }> {
    if (!relPath || relPath.includes('\0')) {
      throw new HttpError(400, '文件路径不能为空');
    }
    if (path.isAbsolute(relPath) || relPath.startsWith('/')) {
      throw new HttpError(400, '只允许仓库内的相对路径');
    }
    const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
    if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
      throw new HttpError(400, '非法文件路径');
    }
    const absPath = path.resolve(this.rootReal, normalized);
    if (absPath !== this.rootReal && !absPath.startsWith(this.rootReal + path.sep)) {
      throw new HttpError(400, '非法文件路径');
    }
    let real: string;
    try {
      real = await fs.realpath(absPath);
    } catch {
      throw new HttpError(404, `文件不存在: ${relPath}`);
    }
    if (real !== this.rootReal && !real.startsWith(this.rootReal + path.sep)) {
      throw new HttpError(400, '非法文件路径');
    }
    return { relPath: normalized, absPath: real };
  }

  async listFiles(): Promise<RepoFile[]> {
    const files: RepoFile[] = [];

    const walk = async (dirAbs: string, dirRel: string): Promise<void> => {
      const entries = await fs.readdir(dirAbs, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(dirAbs, entry.name);
        const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(abs, rel);
        } else if (entry.isFile() && MARKDOWN_EXTS.has(path.extname(entry.name).toLowerCase())) {
          try {
            const stat = await fs.stat(abs);
            const raw = await fs.readFile(abs, 'utf8');
            files.push({
              path: rel,
              title: quickTitle(raw, rel),
              size: stat.size,
              mtimeMs: stat.mtimeMs,
            });
          } catch (error) {
            this.log.warn(`读取文件失败 ${rel}: ${(error as Error).message}`);
          }
        }
      }
    };

    await walk(this.rootReal, '');
    files.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
    return files;
  }

  async readMarkdown(relPath: string): Promise<{ relPath: string; absPath: string; content: string }> {
    const { relPath: safeRel, absPath } = await this.safeResolve(relPath);
    const ext = path.extname(absPath).toLowerCase();
    if (!MARKDOWN_EXTS.has(ext)) {
      throw new HttpError(400, `只支持 Markdown 文件 (${[...MARKDOWN_EXTS].join(', ')})`);
    }
    const content = await fs.readFile(absPath, 'utf8');
    return { relPath: safeRel, absPath, content };
  }

  async resolveAsset(relPath: string): Promise<{ absPath: string; mimeType: string }> {
    const { absPath } = await this.safeResolve(relPath);
    const ext = path.extname(absPath).toLowerCase();
    const mimeType = IMAGE_MIME[ext];
    if (!mimeType) {
      throw new HttpError(400, '只支持访问仓库内的图片资源');
    }
    return { absPath, mimeType };
  }

  /** 判断某个仓库相对路径是否存在且为文件 */
  async fileExists(relPath: string): Promise<boolean> {
    const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
    if (path.isAbsolute(normalized) || normalized.startsWith('..')) return false;
    const abs = path.resolve(this.rootReal, normalized);
    if (!abs.startsWith(this.rootReal + path.sep)) return false;
    try {
      const stat = await fs.stat(abs);
      return stat.isFile();
    } catch {
      return false;
    }
  }
}
