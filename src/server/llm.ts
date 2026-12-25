import fs from 'node:fs/promises';
import type { AppConfig } from './config.js';
import type { Logger } from './log.js';
import { HttpError } from './errors.js';

export interface SummaryResult {
  summary: string;
  tags: string[];
}

const SUMMARY_MAX_CHARS = 100;

function stripMarkdownForPrompt(markdown: string, maxChars: number): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^!\[[^\]]*\]\([^)]*\)\s*$/.test(trimmed)) continue;
    if (/^\s*(\|---|:?-+:?\s*\|)/.test(line)) continue;
    if (trimmed.length === 0) {
      if (kept.length && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    // 保留标题完整，正文去掉大部分 markdown 标记
    const cleaned = line
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`>#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) kept.push(cleaned);
  }
  const text = kept.join('\n').trim();
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n...(内容已截断)` : text;
}

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join('') : value;
}

function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^\s*Thinking[\s\S]*?<\/think>/i, '')
    .trim();
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fenced?.[1], text];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export class LlmService {
  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
  ) {}

  private async resolveApiKey(): Promise<string> {
    if (this.config.llmApiKeyFile) {
      try {
        const key = (await fs.readFile(this.config.llmApiKeyFile, 'utf8')).trim();
        if (key) return key;
      } catch (error) {
        this.log.warn(`读取 LLM_API_KEY_FILE 失败: ${(error as Error).message}`);
      }
    }
    return this.config.llmApiKey;
  }

  isConfigured(): boolean {
    return Boolean(this.config.llmBaseUrl && this.config.llmModel);
  }

  async generateSummary(input: { title: string; markdown: string }): Promise<SummaryResult> {
    if (!this.isConfigured()) {
      throw new HttpError(503, '本地大模型未配置，请检查 LLM_BASE_URL / LLM_MODEL');
    }
    const digest = stripMarkdownForPrompt(input.markdown, 6000);
    if (!digest) {
      throw new HttpError(400, '文章内容为空，无法生成摘要');
    }

    const systemPrompt = [
      '你是一名掘金技术博客编辑。请阅读文章，提炼摘要和标签。',
      `摘要要求：中文，70～90 个汉字，严格不超过 ${SUMMARY_MAX_CHARS} 个字符（含标点），准确概括文章主题和核心结论，句子完整，不要使用“本文”“这篇文章”开头。`,
      '标签要求：3 到 5 个，适合掘金技术标签，简短（每个不超过 10 个字），不要带 # 号。',
      '只输出一个 JSON 对象，不要输出任何解释或 markdown 代码块，格式为：',
      '{"summary":"摘要内容","tags":["标签1","标签2","标签3"]}',
    ].join('\n');

    const userPrompt = `文章标题：${input.title || '（无标题）'}\n\n文章内容：\n${digest}`;
    const apiKey = await this.resolveApiKey();
    const url = `${this.config.llmBaseUrl}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.llmTimeoutMs);

    try {
      this.log.info(`调用本地大模型生成摘要: ${url} model=${this.config.llmModel}`);
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.config.llmModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.3,
          max_tokens: 512,
          stream: false,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new HttpError(
          502,
          `大模型接口返回 ${response.status}: ${body.slice(0, 300)}`,
        );
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      };
      const rawContent = data.choices?.[0]?.message?.content ?? '';
      const content = stripThinking(rawContent);
      if (!content) {
        throw new HttpError(502, '大模型返回了空内容');
      }

      const parsed = extractJsonObject(content);
      let summary = '';
      let tags: string[] = [];
      if (parsed) {
        if (typeof parsed.summary === 'string') summary = parsed.summary.trim();
        if (Array.isArray(parsed.tags)) {
          tags = parsed.tags.map((tag) => String(tag ?? '').trim().replace(/^#/, '')).filter(Boolean);
        }
      }
      if (!summary) {
        summary = content
          .replace(/^["'\s]+|["'\s]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim();
      }
      summary = truncateChars(summary, SUMMARY_MAX_CHARS);
      tags = [...new Set(tags)].slice(0, 5);

      return { summary, tags };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if ((error as Error).name === 'AbortError') {
        throw new HttpError(504, `调用大模型超时（${Math.round(this.config.llmTimeoutMs / 1000)} 秒）`);
      }
      throw new HttpError(502, `调用大模型失败: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
