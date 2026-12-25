<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from './api';
import type {
  AppMeta,
  ArticleDetail,
  Job,
  JuejinStatus,
  RepoFile,
  RepoStatus,
} from './types';
import LoginView from './components/LoginView.vue';
import FileTree from './components/FileTree.vue';
import PreviewPane from './components/PreviewPane.vue';
import PublishForm from './components/PublishForm.vue';
import JobMonitor from './components/JobMonitor.vue';
import JobHistoryModal from './components/JobHistoryModal.vue';
import JuejinLoginModal from './components/JuejinLoginModal.vue';

const authed = ref<boolean | null>(null);
const meta = ref<AppMeta>({
  categories: [],
  limits: { summaryMaxChars: 100, titleMaxChars: 100, tagsMaxCount: 5, tagMaxChars: 20 },
});
const repoStatus = ref<RepoStatus | null>(null);
const files = ref<RepoFile[]>([]);
const filesLoading = ref(false);
const selectedPath = ref<string | null>(null);
const detail = ref<ArticleDetail | null>(null);
const detailLoading = ref(false);

const juejinStatus = ref<JuejinStatus | null>(null);
const juejinMessage = ref('');
const juejinChecking = ref(false);
const syncing = ref(false);
const bannerError = ref('');
const showLoginModal = ref(false);
const showHistory = ref(false);
const monitorJob = ref<Job | null>(null);

let jobTimer: ReturnType<typeof setTimeout> | null = null;

const juejinHasState = computed(() => Boolean(juejinStatus.value?.hasStateFile));

function clearJobTimer() {
  if (jobTimer) {
    clearTimeout(jobTimer);
    jobTimer = null;
  }
}

async function loadMeta() {
  try {
    meta.value = await api<AppMeta>('/api/meta');
  } catch (error) {
    bannerError.value = (error as Error).message;
  }
}

async function loadRepoStatus() {
  try {
    repoStatus.value = await api<RepoStatus>('/api/repo/status');
  } catch (error) {
    bannerError.value = (error as Error).message;
  }
}

async function loadFiles(autoSelect = false) {
  filesLoading.value = true;
  bannerError.value = '';
  try {
    const result = await api<{ files: RepoFile[]; repo: RepoStatus }>('/api/files');
    files.value = result.files;
    repoStatus.value = result.repo;
    if (autoSelect && !selectedPath.value && result.files.length > 0) {
      await selectFile(result.files[0].path);
    }
  } catch (error) {
    bannerError.value = (error as Error).message;
  } finally {
    filesLoading.value = false;
  }
}

async function selectFile(path: string) {
  selectedPath.value = path;
  detailLoading.value = true;
  bannerError.value = '';
  try {
    detail.value = await api<ArticleDetail>(
      `/api/files/detail?path=${encodeURIComponent(path)}`,
    );
  } catch (error) {
    detail.value = null;
    bannerError.value = (error as Error).message;
  } finally {
    detailLoading.value = false;
  }
}

async function syncRepo() {
  if (syncing.value) return;
  syncing.value = true;
  bannerError.value = '';
  try {
    const result = await api<{ ok: boolean; message: string }>('/api/repo/sync', {
      method: 'POST',
    });
    juejinMessage.value = result.ok ? `仓库同步完成：${result.message}` : `仓库同步失败：${result.message}`;
    await loadFiles();
    await loadRepoStatus();
    if (selectedPath.value) await selectFile(selectedPath.value);
  } catch (error) {
    bannerError.value = (error as Error).message;
  } finally {
    syncing.value = false;
  }
}

async function refreshFiles() {
  await loadFiles();
  if (selectedPath.value) await selectFile(selectedPath.value);
}

async function loadJuejinStatus() {
  try {
    juejinStatus.value = await api<JuejinStatus>('/api/juejin/status');
  } catch (error) {
    bannerError.value = (error as Error).message;
  }
}

async function checkJuejin() {
  if (juejinChecking.value) return;
  juejinChecking.value = true;
  juejinMessage.value = '';
  try {
    const result = await api<{ loggedIn: boolean; message: string }>('/api/juejin/check', {
      method: 'POST',
    });
    juejinMessage.value = result.message;
    await loadJuejinStatus();
  } catch (error) {
    juejinMessage.value = `检查失败：${(error as Error).message}`;
  } finally {
    juejinChecking.value = false;
  }
}

function onLoginSuccess() {
  showLoginModal.value = false;
  juejinMessage.value = '掘金登录状态已更新';
  void loadJuejinStatus();
}

async function pollJob(jobId: string) {
  clearJobTimer();
  try {
    const result = await api<{ job: Job }>(`/api/jobs/${encodeURIComponent(jobId)}`);
    if (monitorJob.value?.id === jobId || !monitorJob.value) {
      monitorJob.value = result.job;
    }
    if (result.job.status === 'queued' || result.job.status === 'running') {
      jobTimer = setTimeout(() => void pollJob(jobId), 1000);
    } else if (result.job.status === 'failed') {
      bannerError.value = `发布任务失败：${result.job.error || '未知错误'}`;
    } else if (result.job.status === 'done') {
      // 任务完成后刷新文件列表和详情，立即更新文章“已发布 / 未发布”状态
      await refreshFiles();
    }
  } catch (error) {
    bannerError.value = (error as Error).message;
  }
}

function onSubmitted(job: Job) {
  monitorJob.value = job;
  void pollJob(job.id);
}

function openJob(job: Job) {
  monitorJob.value = job;
  if (job.status === 'queued' || job.status === 'running') {
    void pollJob(job.id);
  } else {
    clearJobTimer();
  }
}

function closeMonitor() {
  clearJobTimer();
  monitorJob.value = null;
}

async function logout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  authed.value = false;
  resetWorkspace();
}

function resetWorkspace() {
  clearJobTimer();
  files.value = [];
  detail.value = null;
  selectedPath.value = null;
  monitorJob.value = null;
  repoStatus.value = null;
  juejinStatus.value = null;
  showLoginModal.value = false;
  showHistory.value = false;
  juejinMessage.value = '';
}

async function onAuthenticated() {
  authed.value = true;
  bannerError.value = '';
  await loadMeta();
  await Promise.all([loadJuejinStatus(), loadRepoStatus(), loadFiles(true)]);
}

function onAuthExpired() {
  authed.value = false;
  resetWorkspace();
}

onMounted(async () => {
  window.addEventListener('auth-expired', onAuthExpired);
  try {
    await api('/api/auth/me');
    await onAuthenticated();
  } catch {
    authed.value = false;
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('auth-expired', onAuthExpired);
  clearJobTimer();
});
</script>

<template>
  <div v-if="authed === null" class="app-loading">正在检查登录状态...</div>
  <LoginView v-else-if="!authed" @logged-in="onAuthenticated" />
  <div v-else class="app-shell">
    <header class="topbar">
      <div class="topbar-brand">
        <div class="brand-logo small">掘</div>
        <div class="topbar-title-block">
          <div class="topbar-title">掘金博客发布台</div>
          <div class="topbar-sub" :title="repoStatus?.repoDir || ''">
            <template v-if="repoStatus">
              <span class="mono">{{ repoStatus.repoDir }}</span>
              <span v-if="repoStatus.isGitRepo" class="repo-pill">
                {{ repoStatus.branch }}@{{ repoStatus.commit || '?' }}
              </span>
              <span v-if="repoStatus.isGitRepo && !repoStatus.gitSyncEnabled" class="muted">
                Git 自动同步未开启
              </span>
            </template>
            <template v-else>正在读取仓库信息...</template>
          </div>
        </div>
      </div>
      <div class="topbar-actions">
        <button class="btn btn-secondary btn-sm" :disabled="syncing" @click="syncRepo">
          {{ syncing ? '同步中...' : '同步仓库' }}
        </button>
        <span class="juejin-indicator">
          <span class="dot" :class="{ online: juejinHasState }"></span>
          {{ juejinHasState ? '掘金登录态已保存' : '尚未登录掘金' }}
        </span>
        <button class="btn btn-primary btn-sm" @click="showLoginModal = true">登录掘金</button>
        <button class="btn btn-secondary btn-sm" :disabled="juejinChecking" @click="checkJuejin">
          {{ juejinChecking ? '检查中...' : '检查登录' }}
        </button>
        <button class="btn btn-ghost btn-sm" @click="showHistory = true">发布记录</button>
        <button class="btn btn-ghost btn-sm" @click="logout">退出</button>
      </div>
    </header>

    <div v-if="bannerError" class="banner-error">
      <span>{{ bannerError }}</span>
      <button type="button" class="link-btn" @click="bannerError = ''">关闭</button>
    </div>
    <div v-if="juejinMessage" class="banner-info">
      <span>{{ juejinMessage }}</span>
      <button type="button" class="link-btn" @click="juejinMessage = ''">关闭</button>
    </div>

    <main class="workspace">
      <FileTree
        :files="files"
        :selected-path="selectedPath"
        :loading="filesLoading"
        @select="selectFile"
        @refresh="refreshFiles"
      />
      <PreviewPane :detail="detail" :loading="detailLoading" />
      <PublishForm
        :detail="detail"
        :categories="meta.categories"
        :limits="meta.limits"
        :juejin-has-state="juejinHasState"
        @submitted="onSubmitted"
        @need-login="showLoginModal = true"
      />
    </main>

    <JobMonitor v-if="monitorJob" :job="monitorJob" @close="closeMonitor" />
    <JuejinLoginModal
      v-if="showLoginModal"
      @close="showLoginModal = false"
      @success="onLoginSuccess"
    />
    <JobHistoryModal
      v-if="showHistory"
      @close="showHistory = false"
      @select="openJob"
    />
  </div>
</template>
