import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from './config.js';
import { isPasswordHashFormat, verifyPassword } from './credentials.js';

export const SESSION_COOKIE = 'bp_session';

interface SessionPayload {
  sub: 'admin';
  exp: number;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function fromBase64url(value: string): Buffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded + '='.repeat((4 - (padded.length % 4)) % 4), 'base64');
}

function sign(data: string, secret: string): string {
  return base64url(crypto.createHmac('sha256', secret).update(data).digest());
}

export function createSessionToken(config: AppConfig): string {
  const payload: SessionPayload = {
    sub: 'admin',
    exp: Math.floor(Date.now() / 1000) + config.sessionTtlHours * 3600,
  };
  const body = base64url(JSON.stringify(payload));
  return `${body}.${sign(body, config.sessionSecret)}`;
}

export function verifySessionToken(token: string | undefined, config: AppConfig): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [body, signature] = parts;
  const expected = sign(body, config.sessionSecret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const payload = JSON.parse(fromBase64url(body).toString('utf8')) as SessionPayload;
    return payload.sub === 'admin' && typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function safeEqualText(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function setSessionCookie(reply: FastifyReply, config: AppConfig): void {
  reply.setCookie(SESSION_COOKIE, createSessionToken(config), {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: config.sessionTtlHours * 3600,
  });
}

export function clearSessionCookie(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(SESSION_COOKIE, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
  });
}

const PUBLIC_API = new Set(['/api/health', '/api/auth/login']);

export function registerAuthGuard(app: FastifyInstance, config: AppConfig): void {
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const url = request.url.split('?')[0];
    if (!url.startsWith('/api/')) return;
    if (PUBLIC_API.has(url)) return;
    const token = request.cookies?.[SESSION_COOKIE];
    if (!verifySessionToken(token, config)) {
      reply.code(401).send({ error: '未登录或会话已过期' });
      return reply;
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const contentType = String(request.headers['content-type'] || '');
      const contentLength = Number(request.headers['content-length'] || 0);
      const hasBody = contentLength > 0 || Boolean(request.headers['transfer-encoding']);
      if (hasBody && !contentType.includes('application/json')) {
        reply.code(415).send({ error: '请求需要 application/json' });
        return reply;
      }
    }
    return undefined;
  });
}

interface LoginAttempt {
  count: number;
  firstAt: number;
}

const loginAttempts = new Map<string, LoginAttempt>();
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 10 * 60 * 1000;

export function registerAuthRoutes(app: FastifyInstance, config: AppConfig): void {
  app.post<{ Body: { password?: string } }>('/api/auth/login', async (request, reply) => {
    const ip = request.ip || 'unknown';
    const now = Date.now();
    const attempt = loginAttempts.get(ip);
    if (attempt) {
      if (now - attempt.firstAt > WINDOW_MS) {
        loginAttempts.delete(ip);
      } else if (attempt.count >= MAX_ATTEMPTS) {
        return reply.code(429).send({ error: '登录失败次数过多，请稍后再试' });
      }
    }
    const password = typeof request.body?.password === 'string' ? request.body.password : '';
    const passwordOk = Boolean(password) && (
      isPasswordHashFormat(config.appPassword)
        ? verifyPassword(password, config.appPassword)
        : safeEqualText(password, config.appPassword)
    );
    if (!passwordOk) {
      const current = loginAttempts.get(ip) ?? { count: 0, firstAt: now };
      current.count += 1;
      loginAttempts.set(ip, current);
      return reply.code(401).send({ error: '密码错误' });
    }
    loginAttempts.delete(ip);
    setSessionCookie(reply, config);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (_request, reply) => {
    clearSessionCookie(reply, config);
    return { ok: true };
  });

  app.get('/api/auth/me', async () => ({ authenticated: true }));
}
