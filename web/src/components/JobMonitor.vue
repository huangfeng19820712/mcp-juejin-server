<script setup lang="ts">
import { computed } from 'vue';
import type { Job } from '../types';

const props = defineProps<{ job: Job }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const statusLabel = computed(() => {
  switch (props.job.status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '发布中';
    case 'done':
      return '已完成';
    case 'failed':
      return '失败';
    default:
      return props.job.status;
  }
});

function formatTime(value: string): string {
  try {
    return new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return value;
  }
}
</script>

<template>
  <div class="job-monitor" :class="`job-${job.status}`">
    <div class="job-monitor-header">
      <div class="job-monitor-title">
        <span class="job-status-dot"></span>
        <strong>{{ statusLabel }}</strong>
        <span class="job-mode">{{ job.mode === 'publish' ? '发布文章' : '保存草稿' }}</span>
      </div>
      <button class="modal-close small" type="button" title="关闭" @click="emit('close')">×</button>
    </div>
    <div class="job-article-title" :title="job.title">{{ job.title }}</div>
    <ul class="job-steps">
      <li v-for="step in job.steps" :key="step.key" :class="`step-${step.status}`">
        <span class="step-icon">
          {{ step.status === 'done' ? '✓' : step.status === 'error' ? '✕' : '…' }}
        </span>
        <div class="step-content">
          <span class="step-label">{{ step.label }}</span>
          <span v-if="step.message" class="step-message">{{ step.message }}</span>
        </div>
        <span class="step-time">{{ formatTime(step.time) }}</span>
      </li>
      <li v-if="job.status === 'queued' && !job.steps.length" class="step-running">
        <span class="step-icon">…</span>
        <div class="step-content"><span class="step-label">等待执行</span></div>
      </li>
    </ul>
    <p v-if="job.error" class="job-error">{{ job.error }}</p>
    <div v-if="job.status === 'done' && job.result" class="job-result">
      <p>{{ job.result.message || '任务完成' }}</p>
      <a
        v-if="job.result.url"
        class="btn btn-secondary btn-sm"
        :href="job.result.url"
        target="_blank"
        rel="noopener noreferrer"
      >
        打开掘金页面
      </a>
    </div>
  </div>
</template>
