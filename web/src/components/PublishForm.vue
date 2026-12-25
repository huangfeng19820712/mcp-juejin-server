<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api } from '../api';
import type { AppMeta, ArticleDetail, Job } from '../types';

const props = defineProps<{
  detail: ArticleDetail | null;
  categories: string[];
  limits: AppMeta['limits'];
  juejinHasState: boolean;
}>();

const emit = defineEmits<{
  (e: 'submitted', job: Job): void;
  (e: 'need-login'): void;
}>();

const title = ref('');
const category = ref('前端');
const tags = ref<string[]>([]);
const tagInput = ref('');
const tagError = ref('');
const summary = ref('');
const cover = ref('');

const aiLoading = ref(false);
const aiMessage = ref('');
const formError = ref('');
const formMessage = ref('');
const submittingMode = ref<'draft' | 'publish' | null>(null);
const tagInputEl = ref<HTMLInputElement | null>(null);

const summaryCount = computed(() => Array.from(summary.value).length);
const titleCount = computed(() => Array.from(title.value).length);
const submitting = computed(() => submittingMode.value !== null);

watch(
  () => props.detail,
  (detail) => {
    formError.value = '';
    formMessage.value = '';
    aiMessage.value = '';
    tagError.value = '';
    tagInput.value = '';
    if (!detail) {
      title.value = '';
      tags.value = [];
      summary.value = '';
      cover.value = '';
      return;
    }
    const used = detail.lastUsed;
    title.value = detail.title || '';
    const fromMeta = detail.metadata.categories.find((item) => props.categories.includes(item));
    const usedCategory = used?.category && props.categories.includes(used.category) ? used.category : null;
    category.value = usedCategory || fromMeta || props.categories[0] || '前端';
    const preferredTags = used?.tags?.length ? used.tags : detail.metadata.tags;
    tags.value = preferredTags.slice(0, props.limits.tagsMaxCount);
    summary.value = used?.summary || detail.metadata.description || '';
    cover.value = used?.cover || detail.metadata.cover || '';
  },
  { immediate: true },
);

function addTag(rawValue?: string) {
  const raw = (rawValue ?? tagInput.value).trim();
  if (!raw) return;
  tagError.value = '';
  const parts = raw
    .split(/[,，]/)
    .map((item) => item.trim().replace(/^#/, ''))
    .filter(Boolean);
  for (const part of parts) {
    if (tags.value.includes(part)) continue;
    if (tags.value.length >= props.limits.tagsMaxCount) {
      tagError.value = `标签最多 ${props.limits.tagsMaxCount} 个`;
      break;
    }
    if (Array.from(part).length > props.limits.tagMaxChars) {
      tagError.value = `单个标签不能超过 ${props.limits.tagMaxChars} 个字符`;
      continue;
    }
    tags.value.push(part);
  }
  tagInput.value = '';
}

function removeTag(index: number) {
  tags.value.splice(index, 1);
  tagError.value = '';
}

function onTagKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
    event.preventDefault();
    addTag();
  } else if (event.key === 'Backspace' && !tagInput.value && tags.value.length) {
    tags.value.pop();
  }
}

async function generateSummary() {
  if (!props.detail || aiLoading.value) return;
  aiLoading.value = true;
  aiMessage.value = '';
  formError.value = '';
  try {
    const result = await api<{ summary: string; tags: string[]; model: string }>(
      '/api/ai/summary',
      {
        method: 'POST',
        body: { path: props.detail.path, title: title.value.trim() || props.detail.title },
      },
    );
    summary.value = result.summary;
    if (result.tags.length) {
      tags.value = result.tags.slice(0, props.limits.tagsMaxCount);
    }
    aiMessage.value = `已由本地模型 ${result.model} 生成摘要和标签建议，可继续修改`;
  } catch (error) {
    formError.value = `AI 生成失败：${(error as Error).message}`;
  } finally {
    aiLoading.value = false;
  }
}

async function submit(mode: 'draft' | 'publish') {
  if (!props.detail || submitting.value) return;
  formError.value = '';
  formMessage.value = '';
  const trimmedTitle = title.value.trim();
  const trimmedSummary = summary.value.trim();
  if (!trimmedTitle) {
    formError.value = '请填写文章标题';
    return;
  }
  if (Array.from(trimmedTitle).length > props.limits.titleMaxChars) {
    formError.value = `标题不能超过 ${props.limits.titleMaxChars} 个字符`;
    return;
  }
  if (!props.categories.includes(category.value)) {
    formError.value = '请选择有效的文章分类';
    return;
  }
  if (tags.value.length > props.limits.tagsMaxCount) {
    formError.value = `标签最多 ${props.limits.tagsMaxCount} 个`;
    return;
  }
  if (Array.from(trimmedSummary).length > props.limits.summaryMaxChars) {
    formError.value = `摘要不能超过 ${props.limits.summaryMaxChars} 个字符`;
    return;
  }
  if (mode === 'publish') {
    if (!trimmedSummary) {
      formError.value = '发布文章需要填写摘要，可点击“AI 生成摘要”';
      return;
    }
    if (tags.value.length === 0) {
      formError.value = '发布文章至少需要 1 个标签';
      return;
    }
    if (!window.confirm('确认直接发布到掘金？发布后文章将公开可见。')) return;
  }
  if (!props.juejinHasState) {
    formError.value = '尚未保存掘金登录状态，请先登录掘金';
    return;
  }

  submittingMode.value = mode;
  try {
    const result = await api<{ jobId: string; job: Job }>('/api/publish', {
      method: 'POST',
      body: {
        path: props.detail.path,
        title: trimmedTitle,
        category: category.value,
        tags: tags.value,
        summary: trimmedSummary,
        cover: cover.value.trim(),
        mode,
      },
    });
    formMessage.value =
      mode === 'draft'
        ? '已提交保存草稿任务，进度见右下角任务面板'
        : '已提交发布任务，进度见右下角任务面板';
    emit('submitted', result.job);
  } catch (error) {
    formError.value = (error as Error).message;
  } finally {
    submittingMode.value = null;
  }
}
</script>

<template>
  <section class="publish-panel">
    <div class="publish-panel-header">
      <span class="panel-title">发布信息</span>
      <span v-if="detail" class="publish-status-inline">
        <span
          class="publish-badge"
          :class="detail.publication?.published ? 'published' : 'unpublished'"
        >
          {{ detail.publication?.published ? '已发布' : '未发布' }}
        </span>
        <span class="panel-subtitle">填写并发布到掘金</span>
      </span>
    </div>

    <div v-if="!detail" class="publish-empty">
      先在左侧选择一篇文章，即可在这里填写发布信息。
    </div>

    <template v-else>
      <div class="form-field">
        <div class="field-row">
          <label class="field-label" for="publish-title">标题</label>
          <span class="field-count" :class="{ over: titleCount > limits.titleMaxChars }">
            {{ titleCount }}/{{ limits.titleMaxChars }}
          </span>
        </div>
        <input
          id="publish-title"
          v-model="title"
          class="input"
          :maxlength="limits.titleMaxChars"
          placeholder="请输入文章标题"
        />
      </div>

      <div class="form-field">
        <label class="field-label" for="publish-category">分类</label>
        <select id="publish-category" v-model="category" class="input select">
          <option v-for="item in categories" :key="item" :value="item">{{ item }}</option>
        </select>
      </div>

      <div class="form-field">
        <div class="field-row">
          <label class="field-label" for="publish-tag-input">标签</label>
          <span class="field-count">{{ tags.length }}/{{ limits.tagsMaxCount }}</span>
        </div>
        <div class="tag-input-wrap" @click="tagInputEl?.focus()">
          <span v-for="(tag, index) in tags" :key="tag" class="tag-chip">
            {{ tag }}
            <button type="button" class="tag-remove" title="移除" @click.stop="removeTag(index)">
              ×
            </button>
          </span>
          <input
            id="publish-tag-input"
            ref="tagInputEl"
            v-model="tagInput"
            class="tag-input"
            :placeholder="tags.length >= limits.tagsMaxCount ? '已达上限' : '输入标签，回车或逗号添加'"
            :disabled="tags.length >= limits.tagsMaxCount"
            :maxlength="limits.tagMaxChars"
            @keydown="onTagKeydown"
            @blur="addTag()"
          />
        </div>
        <p v-if="tagError" class="field-error">{{ tagError }}</p>
      </div>

      <div class="form-field">
        <div class="field-row">
          <label class="field-label" for="publish-summary">摘要</label>
          <span class="field-count" :class="{ over: summaryCount > limits.summaryMaxChars }">
            {{ summaryCount }}/{{ limits.summaryMaxChars }}
          </span>
        </div>
        <textarea
          id="publish-summary"
          v-model="summary"
          class="input textarea"
          rows="4"
          placeholder="文章摘要，或点击下方按钮让本地大模型生成"
        ></textarea>
        <div class="ai-row">
          <button
            type="button"
            class="btn btn-ai btn-sm"
            :disabled="aiLoading || submitting"
            @click="generateSummary"
          >
            {{ aiLoading ? '本地模型生成中...' : '✨ AI 生成摘要和标签' }}
          </button>
          <span v-if="aiMessage" class="ai-message">{{ aiMessage }}</span>
        </div>
      </div>

      <div class="form-field">
        <div class="field-row">
          <label class="field-label" for="publish-cover">封面（可选）</label>
          <button
            v-if="detail.metadata.cover"
            type="button"
            class="link-btn"
            @click="cover = detail.metadata.cover || ''"
          >
            使用默认封面
          </button>
        </div>
        <input
          id="publish-cover"
          v-model="cover"
          class="input"
          placeholder="仓库内图片路径或 https:// 图片地址"
        />
        <p class="field-hint">
          当前文章默认封面（frontmatter 或正文开头图片）：{{ detail.metadata.cover || '无' }}
        </p>
      </div>

      <div v-if="!juejinHasState" class="warning-box">
        尚未保存掘金登录状态，请先点击右上角“登录掘金”完成登录。
        <button type="button" class="link-btn" @click="emit('need-login')">去登录</button>
      </div>

      <p v-if="formError" class="error-text">{{ formError }}</p>
      <p v-if="formMessage" class="success-text">{{ formMessage }}</p>

      <div class="publish-actions">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="submitting || !juejinHasState"
          @click="submit('draft')"
        >
          {{ submittingMode === 'draft' ? '提交中...' : '保存草稿' }}
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="submitting || !juejinHasState"
          @click="submit('publish')"
        >
          {{ submittingMode === 'publish' ? '提交中...' : '发布文章' }}
        </button>
      </div>
    </template>
  </section>
</template>
