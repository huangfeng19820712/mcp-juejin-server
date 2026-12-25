import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * 凭据保护工具：
 * - 后台登录密码使用 scrypt 单向哈希（不可逆）
 * - 需要回填到掘金登录页的账号/密码使用 AES-256-GCM 可逆加密，
 *   加密密钥单独存放在 CREDENTIAL_KEY_FILE（建议 chmod 600）
 */

const ENC_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export function generateKeyHex(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function parseKeyMaterial(raw: string): Buffer {
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, 'hex');
  }
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const buffer = Buffer.from(normalized, 'base64');
  if (buffer.length === 32) {
    return buffer;
  }
  throw new Error(
    '加密密钥格式不正确：需要 64 位十六进制（openssl rand -hex 32）或 32 字节 Base64',
  );
}

export function loadKeyFromFile(filePath: string): Buffer {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`无法读取加密密钥文件 ${filePath}: ${(error as Error).message}`);
  }
  return parseKeyMaterial(content);
}

export function encryptSecret(plaintext: string, key: Buffer): string {
  if (key.length !== 32) throw new Error('AES-256-GCM 需要 32 字节密钥');
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${Buffer.concat([iv, tag, ciphertext]).toString('base64url')}`;
}

export function decryptSecret(payload: string, key: Buffer): string {
  const value = payload.trim();
  if (!value.startsWith(ENC_PREFIX)) {
    throw new Error('密文格式不正确（缺少 enc:v1: 前缀）');
  }
  const raw = Buffer.from(value.slice(ENC_PREFIX.length), 'base64url');
  if (raw.length <= IV_BYTES + TAG_BYTES) {
    throw new Error('密文长度不正确');
  }
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function isPasswordHashFormat(value: string): boolean {
  const parts = value.trim().split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, hash] = parts;
  if (![n, r, p].every((item) => /^\d+$/.test(item))) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(salt) || !/^[A-Za-z0-9_-]+$/.test(hash)) return false;
  return Number(n) > 0 && Number(r) > 0 && Number(p) > 0;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    if (!isPasswordHashFormat(storedHash)) return false;
    const parts = storedHash.trim().split('$');
    const [, nRaw, rRaw, pRaw, saltRaw, hashRaw] = parts;
    const n = Number(nRaw);
    const r = Number(rRaw);
    const p = Number(pRaw);
    // 限制参数范围，避免异常配置消耗过多内存/CPU
    if (n > 1_048_576 || r > 32 || p > 16) return false;
    const salt = Buffer.from(saltRaw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const expected = Buffer.from(hashRaw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const actual = crypto.scryptSync(password, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
