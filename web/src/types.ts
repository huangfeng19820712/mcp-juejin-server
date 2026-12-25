export interface ArticlePublicationStatus {
  filePath: string;
  published: boolean;
  publishedAt: string | null;
  publishedUrl: string | null;
  articleId: string | null;
  draftSavedAt: string | null;
}

export interface RepoFile {
  path: string;
  title: string;
  size: number;
  mtimeMs: number;
  publication: ArticlePublicationStatus;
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

export interface ArticleMetadata {
  title: string;
  description?: string;
  tags: string[];
  categories: string[];
  cover?: string;
}

export interface LocalImage {
  alt: string;
  src: string;
  relPath: string;
  exists: boolean;
  url: string | null;
}

export interface FileDefaults {
  filePath: string;
  category: string | null;
  tags: string[];
  summary: string | null;
  cover: string | null;
  updatedAt: string;
}

export interface ArticleDetail {
  path: string;
  title: string;
  metadata: ArticleMetadata;
  frontmatter: Record<string, unknown>;
  markdown: string;
  html: string;
  warnings: string[];
  images: LocalImage[];
  coverUrl: string | null;
  lastUsed: FileDefaults | null;
  publication: ArticlePublicationStatus;
}

export interface JobStep {
  key: string;
  label: string;
  status: 'running' | 'done' | 'error';
  message?: string;
  time: string;
}

export interface JobResult {
  mode?: string;
  url?: string | null;
  articleId?: string | null;
  message?: string;
  localImagesUploaded?: number;
  filePath?: string;
}

export interface Job {
  id: string;
  filePath: string;
  title: string;
  mode: 'draft' | 'publish';
  status: 'queued' | 'running' | 'done' | 'failed';
  steps: JobStep[];
  result: JobResult | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JuejinStatus {
  active: boolean;
  status: 'idle' | 'waiting' | 'success' | 'failed';
  error?: string;
  message?: string;
  captchaSolving?: boolean;
  startedAt: string | null;
  hasStateFile: boolean;
}

export interface AppMeta {
  categories: string[];
  limits: {
    summaryMaxChars: number;
    titleMaxChars: number;
    tagsMaxCount: number;
    tagMaxChars: number;
  };
}
