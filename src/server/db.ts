import { DatabaseSync } from 'node:sqlite';

export type JobStatus = 'queued' | 'running' | 'done' | 'failed';
export type PublishMode = 'draft' | 'publish';

export interface JobStep {
  key: string;
  label: string;
  status: 'running' | 'done' | 'error';
  message?: string;
  time: string;
}

export interface JobRecord {
  id: string;
  filePath: string;
  title: string;
  mode: PublishMode;
  status: JobStatus;
  steps: JobStep[];
  result: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ArticlePublicationStatus {
  filePath: string;
  published: boolean;
  publishedAt: string | null;
  publishedUrl: string | null;
  articleId: string | null;
  draftSavedAt: string | null;
}

export function emptyArticlePublication(filePath: string): ArticlePublicationStatus {
  return {
    filePath,
    published: false,
    publishedAt: null,
    publishedUrl: null,
    articleId: null,
    draftSavedAt: null,
  };
}

export interface FileDefaults {
  filePath: string;
  category: string | null;
  tags: string[];
  summary: string | null;
  cover: string | null;
  updatedAt: string;
}

interface RawJobRow {
  id: string;
  file_path: string;
  title: string;
  mode: PublishMode;
  status: JobStatus;
  steps: string;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export class AppDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        steps TEXT NOT NULL DEFAULT '[]',
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS file_defaults (
        file_path TEXT PRIMARY KEY,
        category TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        summary TEXT,
        cover TEXT,
        updated_at TEXT NOT NULL
      );
    `);
  }

  createJob(job: JobRecord): void {
    this.db
      .prepare(
        `INSERT INTO jobs (id, file_path, title, mode, status, steps, result, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.filePath,
        job.title,
        job.mode,
        job.status,
        JSON.stringify(job.steps),
        job.result ? JSON.stringify(job.result) : null,
        job.error,
        job.createdAt,
        job.updatedAt,
      );
  }

  updateJob(job: JobRecord): void {
    this.db
      .prepare(
        `UPDATE jobs SET status = ?, steps = ?, result = ?, error = ?, title = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        job.status,
        JSON.stringify(job.steps),
        job.result ? JSON.stringify(job.result) : null,
        job.error,
        job.title,
        job.updatedAt,
        job.id,
      );
  }

  private mapJob(row: RawJobRow): JobRecord {
    return {
      id: row.id,
      filePath: row.file_path,
      title: row.title,
      mode: row.mode,
      status: row.status,
      steps: parseJson<JobStep[]>(row.steps, []),
      result: parseJson<Record<string, unknown> | null>(row.result, null),
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as
      | RawJobRow
      | undefined;
    return row ? this.mapJob(row) : null;
  }

  listJobs(limit = 20): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as RawJobRow[];
    return rows.map((row) => this.mapJob(row));
  }

  getFileDefaults(filePath: string): FileDefaults | null {
    const row = this.db
      .prepare('SELECT * FROM file_defaults WHERE file_path = ?')
      .get(filePath) as
      | {
          file_path: string;
          category: string | null;
          tags: string;
          summary: string | null;
          cover: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      filePath: row.file_path,
      category: row.category,
      tags: parseJson<string[]>(row.tags, []),
      summary: row.summary,
      cover: row.cover,
      updatedAt: row.updated_at,
    };
  }

  upsertFileDefaults(defaults: FileDefaults): void {
    this.db
      .prepare(
        `INSERT INTO file_defaults (file_path, category, tags, summary, cover, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(file_path) DO UPDATE SET
           category = excluded.category,
           tags = excluded.tags,
           summary = excluded.summary,
           cover = excluded.cover,
           updated_at = excluded.updated_at`,
      )
      .run(
        defaults.filePath,
        defaults.category,
        JSON.stringify(defaults.tags),
        defaults.summary,
        defaults.cover,
        defaults.updatedAt,
      );
  }

  /** 从已完成任务汇总每篇文章的发布/草稿状态（发布成功过即视为已发布） */
  listArticlePublications(): Map<string, ArticlePublicationStatus> {
    const rows = this.db
      .prepare(
        `SELECT file_path, mode, result, updated_at
         FROM jobs
         WHERE status = 'done' AND mode IN ('draft', 'publish')
         ORDER BY updated_at ASC, created_at ASC`,
      )
      .all() as unknown as Array<{
      file_path: string;
      mode: PublishMode;
      result: string | null;
      updated_at: string;
    }>;
    const map = new Map<string, ArticlePublicationStatus>();
    for (const row of rows) {
      const entry =
        map.get(row.file_path) ?? emptyArticlePublication(row.file_path);
      const result = parseJson<Record<string, unknown>>(row.result, {});
      if (row.mode === 'publish') {
        entry.published = true;
        entry.publishedAt = row.updated_at;
        if (typeof result.url === 'string' && result.url.trim()) {
          entry.publishedUrl = result.url.trim();
        }
        if (
          (typeof result.articleId === 'string' && result.articleId.trim()) ||
          typeof result.articleId === 'number'
        ) {
          entry.articleId = String(result.articleId);
        }
      } else if (row.mode === 'draft') {
        entry.draftSavedAt = row.updated_at;
      }
      map.set(row.file_path, entry);
    }
    return map;
  }

  getArticlePublication(filePath: string): ArticlePublicationStatus {
    return (
      this.listArticlePublications().get(filePath) ??
      emptyArticlePublication(filePath)
    );
  }

  markInterruptedJobs(reason: string): number {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE status IN ('queued', 'running')`,
      )
      .run(reason, now);
    return Number(result.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
