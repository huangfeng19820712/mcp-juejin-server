<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '../api';
import type { JuejinStatus } from '../types';

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'success'): void;
}>();

const status = ref<JuejinStatus>({
  active: false,
  status: 'idle',
  startedAt: null,
  hasStateFile: false,
});
const screenshotUrl = ref('');
const starting = ref(true);
const actionError = ref('');
const inputText = ref('');
const inputEl = ref<HTMLInputElement | null>(null);
const shotEl = ref<HTMLImageElement | null>(null);
const fileEl = ref<HTMLInputElement | null>(null);
const sending = ref(false);
const captchaBusy = ref(false);
const importMessage = ref('');
const dragging = ref(false);

interface DragPoint {
  x: number;
  y: number;
  t: number;
}
let dragPoints: DragPoint[] = [];
let dragStart: { x: number; y: number } | null = null;
let dragStartAt = 0;
let lastRecordAt = 0;

let stopped = false;
let timer: ReturnType<typeof setTimeout> | null = null;

function cleanupShot() {
  if (screenshotUrl.value) {
    URL.revokeObjectURL(screenshotUrl.value);
    screenshotUrl.value = '';
  }
}

async function fetchScreenshot() {
  try {
    const response = await fetch(`/api/juejin/login/screenshot?t=${Date.now()}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) return;
    const blob = await response.blob();
    const next = URL.createObjectURL(blob);
    const previous = screenshotUrl.value;
    screenshotUrl.value = next;
    if (previous) URL.revokeObjectURL(previous);
  } catch {
    // 忽略单次截图失败
  }
}

async function tick() {
  if (stopped) return;
  try {
    const next = await api<JuejinStatus>('/api/juejin/login/status');
    status.value = next;
    if (next.status === 'success') {
      emit('success');
      return;
    }
    if (next.status === 'waiting' && next.active) {
      await fetchScreenshot();
    }
  } catch (error) {
    actionError.value = (error as Error).message;
  }
  if (!stopped) timer = setTimeout(tick, 1200);
}

async function start() {
  starting.value = true;
  actionError.value = '';
  cleanupShot();
  try {
    status.value = await api<JuejinStatus>('/api/juejin/login/start', { method: 'POST' });
    if (status.value.status === 'failed') {
      actionError.value = status.value.error || '打开登录页失败';
    } else {
      await fetchScreenshot();
      scheduleTick();
    }
  } catch (error) {
    actionError.value = (error as Error).message;
  } finally {
    starting.value = false;
  }
}

function scheduleTick() {
  if (stopped) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(tick, 1200);
}

function mapScreenPoint(event: MouseEvent): { x: number; y: number } | null {
  const image = shotEl.value;
  if (!image) return null;
  const rect = image.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  // 按 object-fit: contain 计算图片内容实际绘制区域，避免容器被 max-height 截断后坐标偏移
  const naturalWidth = image.naturalWidth || 1280;
  const naturalHeight = image.naturalHeight || 900;
  const scale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
  const shownWidth = naturalWidth * scale;
  const shownHeight = naturalHeight * scale;
  const left = rect.left + (rect.width - shownWidth) / 2;
  const top = rect.top + (rect.height - shownHeight) / 2;
  return {
    x: Math.round(
      Math.max(0, Math.min(1280, ((event.clientX - left) / shownWidth) * 1280)),
    ),
    y: Math.round(
      Math.max(0, Math.min(900, ((event.clientY - top) / shownHeight) * 900)),
    ),
  };
}

async function clickScreenAt(point: { x: number; y: number }) {
  actionError.value = '';
  try {
    await api('/api/juejin/login/click', { method: 'POST', body: point });
    setTimeout(() => void fetchScreenshot(), 350);
  } catch (error) {
    actionError.value = (error as Error).message;
  }
}

function removeDragListeners() {
  window.removeEventListener('mousemove', onDragMove);
  window.removeEventListener('mouseup', onDragEnd);
}

function startDrag(event: MouseEvent) {
  if (status.value.status !== 'waiting' || !shotEl.value || event.button !== 0) return;
  const point = mapScreenPoint(event);
  if (!point) return;
  event.preventDefault();
  dragging.value = true;
  dragStart = point;
  dragStartAt = performance.now();
  lastRecordAt = dragStartAt;
  dragPoints = [{ ...point, t: 0 }];
  window.addEventListener('mousemove', onDragMove);
  window.addEventListener('mouseup', onDragEnd);
}

function onDragMove(event: MouseEvent) {
  if (!dragging.value || !dragStart) return;
  const point = mapScreenPoint(event);
  if (!point) return;
  const now = performance.now();
  if (now - lastRecordAt < 16) return;
  const last = dragPoints[dragPoints.length - 1];
  if (Math.hypot(point.x - last.x, point.y - last.y) < 2) return;
  dragPoints.push({ ...point, t: Math.round(now - dragStartAt) });
  lastRecordAt = now;
  if (dragPoints.length > 300) {
    dragPoints.splice(1, dragPoints.length - 299);
  }
}

async function onDragEnd(event: MouseEvent) {
  if (!dragging.value || !dragStart) return;
  const point = mapScreenPoint(event) ?? dragPoints[dragPoints.length - 1];
  const start = dragStart;
  const startAt = dragStartAt;
  dragging.value = false;
  removeDragListeners();
  dragStart = null;
  if (!point) {
    dragPoints = [];
    return;
  }
  const last = dragPoints[dragPoints.length - 1];
  if (point.x !== last.x || point.y !== last.y) {
    dragPoints.push({ ...point, t: Math.round(performance.now() - startAt) });
  }
  const moved = Math.hypot(point.x - start.x, point.y - start.y) > 5;
  if (!moved) {
    const clickPoint = { x: start.x, y: start.y };
    dragPoints = [];
    await clickScreenAt(clickPoint);
    return;
  }
  const points = dragPoints.slice(0, 300);
  dragPoints = [];
  actionError.value = '';
  try {
    await api('/api/juejin/login/drag', { method: 'POST', body: { points } });
    setTimeout(() => void fetchScreenshot(), 450);
  } catch (error) {
    actionError.value = (error as Error).message;
  }
}

async function solveCaptcha() {
  if (captchaBusy.value) return;
  captchaBusy.value = true;
  actionError.value = '';
  try {
    status.value = await api<JuejinStatus>('/api/juejin/login/captcha', { method: 'POST' });
    if (status.value.status === 'failed') {
      actionError.value = status.value.error || '自动验证滑块失败';
    }
    await fetchScreenshot();
  } catch (error) {
    actionError.value = (error as Error).message;
  } finally {
    captchaBusy.value = false;
  }
}

async function sendText() {
  const text = inputText.value;
  if (!text || sending.value) return;
  sending.value = true;
  actionError.value = '';
  try {
    await api('/api/juejin/login/type', { method: 'POST', body: { text } });
    inputText.value = '';
    setTimeout(() => void fetchScreenshot(), 350);
  } catch (error) {
    actionError.value = (error as Error).message;
  } finally {
    sending.value = false;
  }
}

async function pressKey(key: string) {
  actionError.value = '';
  try {
    await api('/api/juejin/login/key', { method: 'POST', body: { key } });
    setTimeout(() => void fetchScreenshot(), 350);
  } catch (error) {
    actionError.value = (error as Error).message;
  }
}

async function refreshQr() {
  actionError.value = '';
  try {
    status.value = await api<JuejinStatus>('/api/juejin/login/refresh', { method: 'POST' });
    setTimeout(() => void fetchScreenshot(), 600);
  } catch (error) {
    actionError.value = (error as Error).message;
  }
}

const importText = ref('');

async function submitStatePayload(payload: string) {
  importMessage.value = '';
  actionError.value = '';
  try {
    await api('/api/juejin/state', { method: 'POST', body: { state: payload } });
    importMessage.value = '登录状态已导入，服务器浏览器将使用它登录掘金';
    emit('success');
  } catch (error) {
    actionError.value = `导入失败：${(error as Error).message}`;
  }
}

async function importStateFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    await submitStatePayload(await file.text());
  } finally {
    input.value = '';
  }
}

async function importStateText() {
  const text = importText.value.trim();
  if (!text) {
    actionError.value = '请先粘贴 cookie 或登录状态内容';
    return;
  }
  await submitStatePayload(text);
}

async function close() {
  stopped = true;
  if (timer) clearTimeout(timer);
  removeDragListeners();
  dragging.value = false;
  try {
    await api('/api/juejin/login/cancel', { method: 'POST' });
  } catch {
    // ignore
  }
  cleanupShot();
  emit('close');
}

onMounted(() => {
  void start();
});

onBeforeUnmount(() => {
  stopped = true;
  if (timer) clearTimeout(timer);
  removeDragListeners();
  cleanupShot();
});
</script>

<template>
  <div class="modal-mask">
    <div class="modal login-modal">
      <div class="modal-header">
        <div>
          <h3>登录掘金</h3>
          <p class="modal-subtitle">
            浏览器运行在服务器上：可扫码、点击输入框输入验证码，或按住鼠标在画面中拖动滑块；配置账号密码后会自动登录并识别滑块验证码
          </p>
        </div>
        <button class="modal-close" type="button" title="关闭" @click="close">×</button>
      </div>

      <div class="modal-body">
        <div class="login-status-line">
          <span v-if="starting">正在启动服务器浏览器...</span>
          <span v-else-if="status.status === 'waiting'">等待登录（二维码会自动刷新画面）</span>
          <span v-else-if="status.status === 'failed'" class="error-text">
            登录会话失败：{{ status.error || '未知错误' }}
          </span>
          <span v-else-if="status.status === 'success'" class="success-text">登录成功</span>
          <span v-else>登录会话已关闭</span>
        </div>
        <p v-if="status.message" class="login-message">{{ status.message }}</p>

        <div v-if="status.status === 'waiting'" class="screen-wrap">
          <img
            v-if="screenshotUrl"
            ref="shotEl"
            :src="screenshotUrl"
            class="login-screen"
            :class="{ dragging }"
            alt="掘金登录画面，点击或拖动可与页面交互"
            draggable="false"
            @mousedown="startDrag"
          />
          <div v-else class="screen-placeholder">正在加载登录页面截图...</div>
        </div>

        <div v-if="status.status === 'waiting'" class="login-controls">
          <div class="login-control-row">
            <input
              ref="inputEl"
              v-model="inputText"
              class="input input-sm"
              placeholder="先在画面中点击输入框，再在这里输入手机号 / 验证码"
              @keydown.enter.prevent="sendText"
            />
            <button class="btn btn-secondary btn-sm" type="button" :disabled="sending" @click="sendText">
              发送
            </button>
          </div>
          <div class="login-key-row">
            <button
              class="btn btn-primary btn-sm"
              type="button"
              :disabled="status.captchaSolving || captchaBusy"
              @click="solveCaptcha"
            >
              {{ status.captchaSolving || captchaBusy ? '正在验证...' : '自动验证滑块' }}
            </button>
            <button class="btn btn-ghost btn-sm" type="button" @click="pressKey('Backspace')">退格</button>
            <button class="btn btn-ghost btn-sm" type="button" @click="pressKey('Enter')">回车</button>
            <button class="btn btn-ghost btn-sm" type="button" @click="pressKey('Tab')">Tab</button>
            <button class="btn btn-ghost btn-sm" type="button" @click="refreshQr">刷新登录页</button>
          </div>
        </div>

        <p v-if="actionError" class="error-text">{{ actionError }}</p>

        <details class="import-state" open>
          <summary>在本地电脑登录掘金，把登录状态给服务器（推荐）</summary>
          <p class="field-hint">
            在你自己的电脑浏览器上登录掘金后，任选一种方式把登录态交给服务器：
            ① 用 Cookie-Editor 等扩展导出 juejin.cn 的 cookie（JSON），直接粘贴或上传；
            ② 在掘金页面按 F12 → Network → 刷新 → 任意请求的 Request Headers 里复制整条
            <code>cookie:</code> 后面的字符串粘贴进来（含 sessionid 等 httpOnly cookie 时用扩展导出更稳）。
          </p>
          <textarea
            v-model="importText"
            rows="4"
            placeholder="粘贴 cookie 字符串（name=value; ...）或扩展导出的 JSON"
          ></textarea>
          <div class="import-actions">
            <button class="btn btn-secondary" type="button" @click="importStateText">导入粘贴内容</button>
            <label class="btn btn-ghost import-file-btn">
              上传文件
              <input ref="fileEl" type="file" accept=".json,.txt,application/json" @change="importStateFile" hidden />
            </label>
          </div>
          <p v-if="importMessage" class="success-text">{{ importMessage }}</p>
        </details>
      </div>

      <div class="modal-footer">
        <button v-if="status.status === 'failed'" class="btn btn-secondary" type="button" @click="start">
          重新打开登录页
        </button>
        <button class="btn btn-ghost" type="button" @click="close">关闭</button>
      </div>
    </div>
  </div>
</template>
