import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from './config.js';
import type { Logger } from './log.js';
import type { RepoService } from './repo.js';
import { emptyArticlePublication, type AppDatabase } from './db.js';
import type { LlmService } from './llm.js';
import type { JobQueue, PublishRequest } from './jobs.js';
import type { JuejinLoginManager } from '../core/juejin.js';
import { buildParsedArticle } from '../core/article.js';
import { HttpError } from './errors.js';
import {
  JUEJIN_CATEGORIES,
  SUMMARY_MAX_CHARS,
  TAGS_MAX_COUNT,
  TAG_MAX_CHARS,
  TITLE_MAX_CHARS,
} from '../core/constants.js';

export interface ApiDeps {
  config: AppConfig;
  repo: RepoService;
  db: AppDatabase;
  llm: LlmService;
  jobs: JobQueue;
  loginManager: JuejinLoginManager;
  log: Logger;
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function queryString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, `缺少参数: ${name}`);
  }
  return value.trim();
}

function localCoverUrl(cover: string | undefined, fileRelPath: string): string | null {
  if (!cover) return null;
  if (/^https?:\/\//i.test(cover)) return cover;
  const rel = path.posix.normalize(
    cover.startsWith('/')
      ? cover.slice(1)
      : path.posix.join(path.posix.dirname(fileRelPath), cover),
  );
  return `/api/assets?path=${encodeURIComponent(rel)}`;
}

export function registerApiRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const { config, repo, db, llm, jobs, loginManager, log } = deps;

  app.get('/api/health', async () => ({
    ok: true,
    service: 'juejin-blog-publisher',
    time: new Date().toISOString(),
    repoConfigured: Boolean(config.blogRepoDir),
    llmConfigured: llm.isConfigured(),
    browserHeadless: config.playwrightHeadless,
  }));

  app.get('/api/meta', async () => ({
    categories: JUEJIN_CATEGORIES,
    limits: {
      summaryMaxChars: SUMMARY_MAX_CHARS,
      titleMaxChars: TITLE_MAX_CHARS,
      tagsMaxCount: TAGS_MAX_COUNT,
      tagMaxChars: TAG_MAX_CHARS,
    },
  }));

  // ---- 仓库 ----
  app.get('/api/repo/status', async () => repo.status());

  app.post('/api/repo/sync', async () => {
    const result = await repo.sync(true);
    return result;
  });

  app.get('/api/files', async () => {
    await repo.sync(false);
    const rawFiles = await repo.listFiles();
    const publications = db.listArticlePublications();
    const files = rawFiles.map((file) => ({
      ...file,
      publication:
        publications.get(file.path) ?? emptyArticlePublication(file.path),
    }));
    return { files, repo: repo.status() };
  });

  app.get('/api/files/detail', async (request) => {
    const relPath = queryString((request.query as Record<string, unknown>).path, 'path');
    const { relPath: safeRel, content } = await repo.readMarkdown(relPath);
    const parsed = await buildParsedArticle(safeRel, content, repo.getRootReal());
    const lastUsed = db.getFileDefaults(safeRel);
    return {
      path: parsed.path,
      title: parsed.title,
      metadata: parsed.metadata,
      frontmatter: parsed.frontmatter,
      markdown: parsed.markdown,
      html: parsed.html,
      warnings: parsed.warnings,
      images: parsed.images.map((image) => ({
        alt: image.alt,
        src: image.src,
        relPath: image.relPath,
        exists: image.exists,
        url: image.exists ? `/api/assets?path=${encodeURIComponent(image.relPath)}` : null,
      })),
      coverUrl: localCoverUrl(parsed.metadata.cover, safeRel),
      lastUsed,
      publication: db.getArticlePublication(safeRel),
    };
  });

  app.get('/api/assets', async (request, reply) => {
    const relPath = queryString((request.query as Record<string, unknown>).path, 'path');
    const { absPath, mimeType } = await repo.resolveAsset(relPath);
    reply
      .type(mimeType)
      .header('Cache-Control', 'private, max-age=30')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    return reply.send(fs.createReadStream(absPath));
  });

  // ---- 本地大模型摘要 ----
  app.post('/api/ai/summary', async (request) => {
    const body = bodyObject(request.body);
    const relPath = queryString(body.path, 'path');
    const { relPath: safeRel, content } = await repo.readMarkdown(relPath);
    const parsed = await buildParsedArticle(safeRel, content, repo.getRootReal());
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : parsed.title;
    const result = await llm.generateSummary({ title, markdown: parsed.markdown });
    return { ...result, model: config.llmModel };
  });

  // ---- 发布任务 ----
  app.post('/api/publish', async (request, reply) => {
    const body = bodyObject(request.body);
    const filePath = queryString(body.path, 'path');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const category = typeof body.category === 'string' ? body.category.trim() : '';
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    const cover = typeof body.cover === 'string' ? body.cover.trim() : '';
    const modeRaw = typeof body.mode === 'string' ? body.mode : 'draft';
    if (modeRaw !== 'draft' && modeRaw !== 'publish') {
      throw new HttpError(400, 'mode 只能是 draft 或 publish');
    }
    const mode = modeRaw;

    const rawTags = Array.isArray(body.tags) ? body.tags : [];
    const tags = [...new Set(rawTags.map((tag) => String(tag ?? '').trim().replace(/^#/, '')).filter(Boolean))];

    if (!title) throw new HttpError(400, '请填写文章标题');
    if (charLength(title) > TITLE_MAX_CHARS) {
      throw new HttpError(400, `标题不能超过 ${TITLE_MAX_CHARS} 个字符`);
    }
    if (!(JUEJIN_CATEGORIES as readonly string[]).includes(category)) {
      throw new HttpError(400, '请选择有效的掘金文章分类');
    }
    if (tags.length > TAGS_MAX_COUNT) {
      throw new HttpError(400, `标签最多 ${TAGS_MAX_COUNT} 个`);
    }
    const tooLongTag = tags.find((tag) => charLength(tag) > TAG_MAX_CHARS);
    if (tooLongTag) {
      throw new HttpError(400, `标签「${tooLongTag}」超过 ${TAG_MAX_CHARS} 个字符`);
    }
    if (charLength(summary) > SUMMARY_MAX_CHARS) {
      throw new HttpError(400, `摘要不能超过 ${SUMMARY_MAX_CHARS} 个字符`);
    }
    if (mode === 'publish') {
      if (!summary) throw new HttpError(400, '发布文章需要填写摘要');
      if (tags.length === 0) throw new HttpError(400, '发布文章至少需要 1 个标签');
    }
    if (cover && /^javascript:/i.test(cover)) {
      throw new HttpError(400, '封面地址不合法');
    }
    // 校验文件确实存在且可读，并使用规范化后的相对路径记录任务
    const { relPath: safeRel } = await repo.readMarkdown(filePath);

    const input: PublishRequest = {
      path: safeRel,
      title,
      category,
      tags,
      summary,
      cover: cover || undefined,
      mode,
    };
    const job = jobs.enqueue(input);
    log.info(`创建发布任务 ${job.id.slice(0, 8)}: ${title} (${mode})`);
    return reply.code(202).send({ jobId: job.id, job });
  });

  app.get('/api/jobs', async (request) => {
    const query = request.query as Record<string, unknown>;
    const limitRaw = Number.parseInt(String(query.limit ?? '20'), 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 20;
    return { jobs: jobs.listJobs(limit) };
  });

  app.get('/api/jobs/:id', async (request) => {
    const { id } = request.params as { id: string };
    const job = jobs.getJob(id);
    if (!job) throw new HttpError(404, '任务不存在');
    return { job };
  });

  // ---- 掘金登录 ----
  app.get('/api/juejin/status', async () => ({
    ...loginManager.getStatus(),
    hasStateFile: await loginManager.hasStateFile(),
  }));

  app.post('/api/juejin/check', async () => loginManager.checkStoredLogin());

  app.post('/api/juejin/login/start', async () => loginManager.start());

  app.get('/api/juejin/login/status', async () => loginManager.pollStatus());

  app.get('/api/juejin/login/screenshot', async (request, reply) => {
    const image = await loginManager.screenshot();
    if (!image) throw new HttpError(404, '没有进行中的登录会话');
    reply.header('Cache-Control', 'no-store').type('image/png');
    return reply.send(image);
  });

  app.post('/api/juejin/login/click', async (request) => {
    const body = bodyObject(request.body);
    await loginManager.click(Number(body.x), Number(body.y));
    return { ok: true };
  });

  app.post('/api/juejin/login/drag', async (request) => {
    const body = bodyObject(request.body);
    await loginManager.drag(body.points);
    return { ok: true };
  });

  app.post('/api/juejin/login/captcha', async () => loginManager.solveCaptcha());

  app.post('/api/juejin/login/type', async (request) => {
    const body = bodyObject(request.body);
    const text = typeof body.text === 'string' ? body.text : '';
    await loginManager.typeText(text);
    return { ok: true };
  });

  app.post('/api/juejin/login/key', async (request) => {
    const body = bodyObject(request.body);
    await loginManager.pressKey(String(body.key ?? ''));
    return { ok: true };
  });

  app.post('/api/juejin/login/scroll', async (request) => {
    const body = bodyObject(request.body);
    await loginManager.scroll(Number(body.deltaY));
    return { ok: true };
  });

  app.post('/api/juejin/login/refresh', async () => {
    await loginManager.refresh();
    return loginManager.getStatus();
  });

  app.post('/api/juejin/login/cancel', async () => {
    await loginManager.cancel();
    return loginManager.getStatus();
  });

  app.post('/api/juejin/state', async (request) => {
    const body = bodyObject(request.body);
    await loginManager.importState(body.state ?? body);
    return { ok: true };
  });
}
