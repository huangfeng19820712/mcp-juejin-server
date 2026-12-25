import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { AppConfig } from './config.js';
import type { Logger } from './log.js';
import type { AppDatabase, JobRecord, JobStep, PublishMode } from './db.js';
import type { RepoService } from './repo.js';
import { buildParsedArticle } from '../core/article.js';
import {
  JuejinPublisher,
  type PublishHooks,
  type PublishImage,
  type PublishPayload,
  type StepUpdate,
} from '../core/juejin.js';

export interface PublishRequest {
  path: string;
  title: string;
  category: string;
  tags: string[];
  summary: string;
  cover?: string;
  mode: PublishMode;
}

export class JobQueue {
  private readonly queue: string[] = [];
  private draining = false;

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly repo: RepoService,
    private readonly publisher: JuejinPublisher,
    private readonly log: Logger,
  ) {}

  init(): void {
    const interrupted = this.db.markInterruptedJobs('服务重启，任务已中断，请重新提交');
    if (interrupted > 0) {
      this.log.warn(`已将 ${interrupted} 个未完成任务标记为失败（服务重启中断）`);
    }
  }

  enqueue(input: PublishRequest): JobRecord {
    const now = new Date().toISOString();
    const job: JobRecord = {
      id: crypto.randomUUID(),
      filePath: input.path,
      title: input.title,
      mode: input.mode,
      status: 'queued',
      steps: [],
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.createJob(job);
    this.forms.set(job.id, input);
    this.queue.push(job.id);
    void this.drain();
    return job;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const jobId = this.queue.shift();
        if (!jobId) continue;
        await this.process(jobId);
      }
    } finally {
      this.draining = false;
    }
  }

  private async process(jobId: string): Promise<void> {
    const job = this.db.getJob(jobId);
    if (!job) return;
    const touch = () => {
      job.updatedAt = new Date().toISOString();
      this.db.updateJob(job);
    };
    job.status = 'running';
    touch();

    const hooks: PublishHooks = {
      step: (update: StepUpdate) => {
        const step: JobStep = {
          key: update.key,
          label: update.label,
          status: update.status,
          message: update.message,
          time: new Date().toISOString(),
        };
        const existing = job.steps.find((item) => item.key === update.key);
        if (existing) {
          existing.label = step.label;
          existing.status = step.status;
          existing.message = step.message ?? existing.message;
          existing.time = step.time;
        } else {
          job.steps.push(step);
        }
        this.log.info(
          `[任务 ${jobId.slice(0, 8)}] ${update.label}: ${update.status}${
            update.message ? ` - ${update.message}` : ''
          }`,
        );
        touch();
      },
      log: (message: string) => {
        this.log.info(`[任务 ${jobId.slice(0, 8)}] ${message}`);
      },
    };

    try {
      const payload = await this.buildPayload(job);
      const result = await this.publisher.publish(payload, hooks);
      job.status = 'done';
      job.result = {
        mode: result.mode,
        url: result.url ?? null,
        articleId: result.articleId ?? null,
        message: result.message,
        localImagesUploaded: result.localImagesUploaded,
        filePath: job.filePath,
      };
      job.error = null;
      touch();
      this.db.upsertFileDefaults({
        filePath: job.filePath,
        category: payload.category,
        tags: payload.tags,
        summary: payload.summary,
        cover: this.readJobForm(job).cover?.trim() || null,
        updatedAt: new Date().toISOString(),
      });
      this.log.info(`[任务 ${jobId.slice(0, 8)}] 完成: ${result.message}`);
    } catch (error) {
      const message = (error as Error).message || String(error);
      job.status = 'failed';
      job.error = message;
      for (const step of job.steps) {
        if (step.status === 'running') {
          step.status = 'error';
          step.message = step.message && step.message !== message ? step.message : undefined;
          step.time = new Date().toISOString();
        }
      }
      touch();
      this.log.error(`[任务 ${jobId.slice(0, 8)}] 失败: ${message}`);
    } finally {
      this.forms.delete(jobId);
    }
  }

  private async buildPayload(job: JobRecord): Promise<PublishPayload> {
    const { relPath, content } = await this.repo.readMarkdown(job.filePath);
    const parsed = await buildParsedArticle(relPath, content, this.repo.getRootReal());

    const images: PublishImage[] = parsed.images
      .filter((image) => image.exists && image.relPath)
      .map((image) => ({
        src: image.src,
        absPath: image.absPath,
        alt: image.alt,
      }));

    // 发布时使用入队时保存的表单值，避免仓库文件变化影响本次提交
    const form = this.readJobForm(job);

    let coverAbsPath: string | null = null;
    const cover = form.cover?.trim() || parsed.metadata.cover?.trim() || '';
    if (cover && !/^https?:\/\//i.test(cover)) {
      try {
        // 相对路径优先按文章所在目录解析，找不到时再按仓库根目录解析
        const candidates = cover.startsWith('/')
          ? [cover.slice(1)]
          : [path.posix.join(path.posix.dirname(job.filePath), cover), cover];
        for (const candidate of candidates) {
          try {
            const resolved = await this.repo.safeResolve(candidate);
            const stat = await fs.stat(resolved.absPath);
            if (stat.isFile()) {
              coverAbsPath = resolved.absPath;
              break;
            }
          } catch {
            // try next candidate
          }
        }
        if (!coverAbsPath) {
          this.log.warn(`封面文件不存在（忽略）: ${cover}`);
        }
      } catch (error) {
        this.log.warn(`封面文件不可用（忽略）: ${cover} - ${(error as Error).message}`);
      }
    }

    return {
      title: form.title.trim(),
      markdown: parsed.markdown,
      images,
      category: form.category.trim(),
      tags: form.tags.map((tag) => tag.trim()).filter(Boolean).slice(0, 5),
      summary: form.summary.trim(),
      coverAbsPath,
      mode: form.mode,
    };
  }

  private readonly forms = new Map<string, PublishRequest>();

  private readJobForm(job: JobRecord): PublishRequest {
    const form = this.forms.get(job.id);
    if (!form) throw new Error('任务表单数据丢失，请重新提交');
    return form;
  }

  getJob(jobId: string): JobRecord | null {
    return this.db.getJob(jobId);
  }

  listJobs(limit = 30): JobRecord[] {
    return this.db.listJobs(limit);
  }
}
