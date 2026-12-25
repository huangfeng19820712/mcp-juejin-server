<script setup lang="ts">
import { computed, ref } from 'vue';
import type { RepoFile } from '../types';

const props = defineProps<{
  files: RepoFile[];
  selectedPath: string | null;
  loading: boolean;
}>();

const emit = defineEmits<{
  (e: 'select', path: string): void;
  (e: 'refresh'): void;
}>();

const keyword = ref('');
const directPath = ref('');

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  if (!kw) return props.files;
  return props.files.filter(
    (file) =>
      file.path.toLowerCase().includes(kw) || file.title.toLowerCase().includes(kw),
  );
});

function selectDirect() {
  const value = directPath.value.trim().replace(/^\/+/, '');
  if (!value) return;
  emit('select', value);
  directPath.value = '';
}

function splitPath(filePath: string): { dir: string; name: string } {
  const idx = filePath.lastIndexOf('/');
  if (idx === -1) return { dir: '', name: filePath };
  return { dir: filePath.slice(0, idx + 1), name: filePath.slice(idx + 1) };
}

function formatTime(value: string | null | undefined): string {
  if (!value) return '';
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return value;
  }
}

function publicationTitle(file: RepoFile): string {
  const publication = file.publication;
  if (publication?.published) {
    return `已发布${publication.publishedAt ? `于 ${formatTime(publication.publishedAt)}` : ''}`;
  }
  if (publication?.draftSavedAt) {
    return `未发布（已保存草稿：${formatTime(publication.draftSavedAt)}）`;
  }
  return '未发布';
}
</script>

<template>
  <aside class="file-tree">
    <div class="file-tree-header">
      <span class="panel-title">文章文件</span>
      <button class="btn btn-ghost btn-sm" :disabled="loading" @click="emit('refresh')">
        {{ loading ? '刷新中...' : '刷新' }}
      </button>
    </div>
    <div class="file-tree-search">
      <input
        v-model="keyword"
        class="input input-sm"
        placeholder="搜索路径 / 标题，回车打开第一项"
        @keydown.enter.prevent="filtered[0] && emit('select', filtered[0].path)"
      />
    </div>
    <div class="file-list">
      <p v-if="!filtered.length" class="empty-hint">
        {{ loading ? '正在加载文件列表...' : '没有匹配的 Markdown 文件' }}
      </p>
      <button
        v-for="file in filtered"
        :key="file.path"
        class="file-item"
        :class="{ active: file.path === selectedPath }"
        type="button"
        :title="file.path"
        @click="emit('select', file.path)"
      >
        <span class="file-item-top">
          <span class="file-item-name">{{ file.title || splitPath(file.path).name }}</span>
          <span
            class="publish-badge"
            :class="file.publication?.published ? 'published' : 'unpublished'"
            :title="publicationTitle(file)"
          >
            {{ file.publication?.published ? '已发布' : '未发布' }}
          </span>
        </span>
        <span class="file-item-path">{{ splitPath(file.path).dir }}</span>
      </button>
    </div>
    <form class="file-direct" @submit.prevent="selectDirect">
      <label class="field-label" for="direct-path">按路径查看</label>
      <div class="inline-row">
        <input
          id="direct-path"
          v-model="directPath"
          class="input input-sm"
          placeholder="例如 ai/文章.md"
        />
        <button class="btn btn-secondary btn-sm" type="submit">查看</button>
      </div>
    </form>
  </aside>
</template>
