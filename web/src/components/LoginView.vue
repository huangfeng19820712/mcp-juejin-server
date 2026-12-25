<script setup lang="ts">
import { ref } from 'vue';
import { api } from '../api';

const emit = defineEmits<{ (e: 'logged-in'): void }>();

const password = ref('');
const loading = ref(false);
const error = ref('');
const passwordInput = ref<HTMLInputElement | null>(null);

async function submit() {
  if (!password.value) {
    error.value = '请输入登录密码';
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    await api('/api/auth/login', { method: 'POST', body: { password: password.value } });
    password.value = '';
    emit('logged-in');
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-page">
    <div class="login-card">
      <div class="brand">
        <div class="brand-logo">掘</div>
        <div>
          <h1>掘金博客发布台</h1>
          <p>从 Git 仓库选择文章，AI 生成摘要，一键发布到掘金</p>
        </div>
      </div>
      <form class="login-form" @submit.prevent="submit">
        <label class="field-label" for="login-password">访问密码</label>
        <input
          id="login-password"
          ref="passwordInput"
          v-model="password"
          class="input"
          type="password"
          autocomplete="current-password"
          placeholder="请输入后台登录密码"
          autofocus
        />
        <p v-if="error" class="error-text">{{ error }}</p>
        <button class="btn btn-primary btn-block" type="submit" :disabled="loading">
          {{ loading ? '登录中...' : '登录' }}
        </button>
      </form>
      <p class="login-tip">仅限个人使用的文章发布服务，登录后可查看仓库文章与掘金会话。</p>
    </div>
  </div>
</template>
