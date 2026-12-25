<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ArticleDetail } from '../types';

const props = defineProps<{
  detail: ArticleDetail | null;
  loading: boolean;
}>();

const tab = ref<'preview' | 'source'>('preview');

const imageSummary = computed(() => {
  if (!props.detail) return '';
  const total = props.detail.images.length;
  const missing = props.detail.images.filter((image) => !image.exists).length;
  if (!total) return '无本地图片';
  return missing ? `${total} 张本地图片（${missing} 张缺失）` : `${total} 张本地图片`;
});
</script>

<template>
  <section class="preview-pane">
    <div v-if="loading" class="center-state">正在加载文章...</div>
    <div v-else-if="!detail" class="center-state">
      <div class="empty-logo">📄</div>
      <p>从左侧选择一篇 Markdown 文章查看预览</p>
    </div>
    <template v-else>
      <div class="preview-header">
        <div class="preview-title-block">
          <h2>{{ detail.title }}</h2>
          <div class="preview-meta">
            <span class="path-badge">{{ detail.path }}</span>
            <span v-if="detail.metadata.categories.length">
              分类：{{ detail.metadata.categories.join(' / ') }}
            </span>
            <span v-if="detail.metadata.tags.length">
              标签：{{ detail.metadata.tags.join('、') }}
            </span>
            <span>{{ imageSummary }}</span>
          </div>
        </div>
        <div class="segmented">
          <button
            type="button"
            :class="{ active: tab === 'preview' }"
            @click="tab = 'preview'"
          >
            预览
          </button>
          <button type="button" :class="{ active: tab === 'source' }" @click="tab = 'source'">
            源码
          </button>
        </div>
      </div>

      <div v-if="detail.warnings.length" class="warning-box">
        <p v-for="(warning, index) in detail.warnings" :key="index">{{ warning }}</p>
      </div>

      <div v-if="tab === 'preview'" class="markdown-body" v-html="detail.html"></div>
      <pre v-else class="source-view">{{ detail.markdown }}</pre>
    </template>
  </section>
</template>
