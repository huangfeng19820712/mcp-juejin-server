<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '../api';
import type { Job } from '../types';

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'select', job: Job): void;
}>();

const jobs = ref<Job[]>([]);
const loading = ref(true);
const error = ref('');

const STATUS_TEXT: Record<Job['status'], string> = {
  queued: '排队中',
  running: '发布中',
  done: '已完成',
  failed: '失败',
};

function formatTime(value: string): string {
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return value;
  }
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ jobs: Job[] }>('/api/jobs?limit=30');
    jobs.value = result.jobs;
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}

function choose(job: Job) {
  emit('select', job);
  emit('close');
}

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal history-modal">
      <div class="modal-header">
        <div>
          <h3>发布记录</h3>
          <p class="modal-subtitle">最近 30 次保存草稿 / 发布任务</p>
        </div>
        <button class="modal-close" type="button" @click="emit('close')">×</button>
      </div>
      <div class="modal-body">
        <p v-if="loading" class="empty-hint">加载中...</p>
        <p v-else-if="error" class="error-text">{{ error }}</p>
        <p v-else-if="!jobs.length" class="empty-hint">还没有发布记录</p>
        <ul v-else class="history-list">
          <li v-for="job in jobs" :key="job.id">
            <button class="history-item" type="button" @click="choose(job)">
              <div class="history-item-top">
                <span class="history-title">{{ job.title }}</span>
                <span class="status-pill" :class="`status-${job.status}`">
                  {{ STATUS_TEXT[job.status] }}
                </span>
              </div>
              <div class="history-item-meta">
                <span>{{ job.mode === 'publish' ? '发布文章' : '保存草稿' }}</span>
                <span>{{ job.filePath }}</span>
                <span>{{ formatTime(job.createdAt) }}</span>
              </div>
            </button>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>
