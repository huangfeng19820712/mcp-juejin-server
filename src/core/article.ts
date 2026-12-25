import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js';

export interface LocalImageRef {
  alt: string;
  /** 原始 markdown 中的 src，例如 BLOG.assets/a.png */
  src: string;
  /** 相对博客仓库根目录的路径 */
  relPath: string;
  /** 绝对路径 */
  absPath: string;
  exists: boolean;
}

export interface ArticleMetadata {
  title: string;
  description?: string;
  tags: string[];
  categories: string[];
  cover?: string;
}

export interface ParsedArticle {
  path: string;
  title: string;
  metadata: ArticleMetadata;
  frontmatter: Record<string, unknown>;
  /** 去掉 frontmatter 和与标题重复的首个 H1 后的正文 */
  markdown: string;
  html: string;
  images: LocalImageRef[];
  /** frontmatter 等字段无法解析时记录一下，不阻断展示 */
  warnings: string[];
}

export function isRemoteSrc(src: string): boolean {
  return /^(https?:)?\/\//i.test(src) || /^(data|blob):/i.test(src);
}

export function normalizeStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item ?? '').trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[,，]/)
      .map((item) => item.trim().replace(/^#/, ''))
      .filter(Boolean);
  }
  return [];
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function createMarkdownRenderer() {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: false,
    highlight(str: string, lang: string): string {
      if (lang && hljs.getLanguage(lang)) {
        try {
          return `<pre class="hljs"><code>${hljs.highlight(str, {
            language: lang,
            ignoreIllegals: true,
          }).value}</code></pre>`;
        } catch {
          // fall through
        }
      }
      return `<pre class="hljs"><code>${md.utils.escapeHtml(str)}</code></pre>`;
    },
  });

  // 外链新窗口打开
  const defaultLinkOpen =
    md.renderer.rules.link_open ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const href = tokens[idx].attrGet('href') || '';
    if (/^https?:\/\//i.test(href)) {
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener noreferrer');
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  return md;
}

const renderer = createMarkdownRenderer();

/** 将 markdown 中的本地图片解析为仓库内路径（用于预览与发布上传） */
export function collectLocalImages(
  markdown: string,
  fileRelPath: string,
): Array<{ alt: string; src: string; relPath: string }> {
  const tokens = renderer.parse(markdown, {});
  const result: Array<{ alt: string; src: string; relPath: string }> = [];
  const baseDir = path.posix.dirname(fileRelPath);
  for (const token of tokens) {
    if (!token.children) continue;
    for (const child of token.children) {
      if (child.type !== 'image') continue;
      const src = child.attrGet('src');
      if (!src || isRemoteSrc(src)) continue;
      const cleanSrc = decodeURIComponentSafe(src.split('#')[0].split('?')[0]);
      if (!cleanSrc) continue;
      const relPath = cleanSrc.startsWith('/')
        ? path.posix.normalize(cleanSrc.slice(1))
        : path.posix.normalize(path.posix.join(baseDir, cleanSrc));
      if (relPath.startsWith('..')) continue;
      result.push({
        alt: child.content || child.attrGet('alt') || '',
        src,
        relPath,
      });
    }
  }
  return result;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractFirstH1(markdown: string): { title?: string; rest: string } {
  const match = /^\s*#\s+(.+?)\s*(?:\r?\n|$)/.exec(markdown);
  if (!match) return { rest: markdown };
  const title = match[1].replace(/\s+#+\s*$/, '').trim();
  const rest = markdown.slice(match[0].length).replace(/^\s*\n/, '');
  return { title, rest };
}

/** 提取正文开头第一张图片（用于没有 frontmatter cover 时自动作为封面） */
function extractLeadingImageSrc(markdown: string): string | undefined {
  const tokens = renderer.parse(markdown, {});
  const firstInlineIndex = tokens.findIndex(
    (token) =>
      token.type === 'inline' &&
      Array.isArray(token.children) &&
      token.children.some(
        (child) => child.type !== 'text' || child.content.trim().length > 0,
      ),
  );
  if (firstInlineIndex < 0) return undefined;
  if (tokens[firstInlineIndex - 1]?.type !== 'paragraph_open') return undefined;
  const children = tokens[firstInlineIndex].children || [];
  let index = 0;
  while (
    index < children.length &&
    children[index].type === 'text' &&
    !children[index].content.trim()
  ) {
    index += 1;
  }
  const first = children[index];
  if (!first || first.type !== 'image') return undefined;
  const src = first.attrGet('src');
  return src && src.trim() ? src.trim() : undefined;
}

export function parseArticleContent(
  fileRelPath: string,
  rawContent: string,
): Omit<ParsedArticle, 'images'> {
  const warnings: string[] = [];
  let data: Record<string, unknown> = {};
  let markdown = rawContent;

  if (rawContent.startsWith('---')) {
    try {
      const parsed = matter(rawContent);
      data = (parsed.data || {}) as Record<string, unknown>;
      markdown = parsed.content;
    } catch (error) {
      warnings.push(`frontmatter 解析失败，已按普通正文处理: ${(error as Error).message}`);
    }
  }

  const fmTitle = firstString(data.title);
  const h1 = extractFirstH1(markdown);
  let title = fmTitle || h1.title || path.posix.basename(fileRelPath, path.posix.extname(fileRelPath));
  if (h1.title && !fmTitle) {
    markdown = h1.rest;
  } else if (h1.title && fmTitle && h1.title.trim() === fmTitle.trim()) {
    markdown = h1.rest;
  }

  const categories = [
    ...normalizeStringList(data.categories),
    ...normalizeStringList(data.category),
  ];
  const tags = normalizeStringList(data.tags);
  const description = firstString(
    data.description,
    data.summary,
    data.abstract,
    data.excerpt,
  );
  const cover = firstString(
    data.cover,
    data.top_img,
    data.topImg,
    data.image,
    data.featured_image,
    data.featuredImage,
    extractLeadingImageSrc(markdown),
  );

  const metadata: ArticleMetadata = {
    title,
    description,
    tags,
    categories: [...new Set(categories)],
    cover,
  };

  return {
    path: fileRelPath,
    title,
    metadata,
    frontmatter: data,
    markdown,
    html: renderArticleHtml(markdown, fileRelPath),
    warnings,
  };
}

/** 渲染预览 HTML，本地图片地址重写为 /api/assets?path=... */
export function renderArticleHtml(markdown: string, fileRelPath: string): string {
  const baseDir = path.posix.dirname(fileRelPath);
  const env = { baseDir };
  const tokens = renderer.parse(markdown, env);
  for (const token of tokens) {
    if (!token.children) continue;
    for (const child of token.children) {
      if (child.type !== 'image') continue;
      const src = child.attrGet('src');
      if (!src || isRemoteSrc(src)) continue;
      const cleanSrc = decodeURIComponentSafe(src.split('#')[0].split('?')[0]);
      const relPath = cleanSrc.startsWith('/')
        ? path.posix.normalize(cleanSrc.slice(1))
        : path.posix.normalize(path.posix.join(baseDir, cleanSrc));
      if (relPath.startsWith('..')) continue;
      child.attrSet('src', `/api/assets?path=${encodeURIComponent(relPath)}`);
      child.attrSet('loading', 'lazy');
    }
  }
  return renderer.renderer.render(tokens, renderer.options, env);
}

export async function buildParsedArticle(
  fileRelPath: string,
  rawContent: string,
  repoRootReal: string,
): Promise<ParsedArticle> {
  const parsed = parseArticleContent(fileRelPath, rawContent);
  const localImages = collectLocalImages(parsed.markdown, fileRelPath);
  const images: LocalImageRef[] = [];
  for (const img of localImages) {
    const absPath = path.resolve(repoRootReal, img.relPath);
    let exists = false;
    try {
      const stat = await fs.stat(absPath);
      exists = stat.isFile();
    } catch {
      exists = false;
    }
    images.push({ ...img, absPath, exists });
  }
  return {
    path: parsed.path,
    title: parsed.title,
    metadata: parsed.metadata,
    frontmatter: parsed.frontmatter,
    markdown: parsed.markdown,
    html: parsed.html,
    images,
    warnings: parsed.warnings,
  };
}
