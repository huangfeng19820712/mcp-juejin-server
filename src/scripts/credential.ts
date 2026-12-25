import fs from 'node:fs';
import path from 'node:path';
import {
  decryptSecret,
  encryptSecret,
  generateKeyHex,
  hashPassword,
  loadKeyFromFile,
} from '../server/credentials.js';

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

function resolveKeyFile(): string {
  const keyFile =
    argValue('--key-file') ||
    process.env.CREDENTIAL_KEY_FILE ||
    '/etc/blog-publisher/credential.key';
  if (!keyFile) {
    throw new Error('缺少 --key-file 或 CREDENTIAL_KEY_FILE');
  }
  return keyFile;
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (!command || command === '--help' || command === '-h') {
    console.error(
      [
        '用法:',
        '  node build/scripts/credential.js keygen [--key-file 路径]',
        '  node build/scripts/credential.js encrypt [--key-file 路径]  (从 stdin 读明文，输出 enc:v1:...)',
        '  node build/scripts/credential.js decrypt [--key-file 路径]  (从 stdin 读密文，输出明文)',
        '  node build/scripts/credential.js hash-password              (从 stdin 读密码，输出 scrypt 哈希)',
      ].join('\n'),
    );
    process.exit(command ? 0 : 1);
  }

  if (command === 'keygen') {
    const keyFile = resolveKeyFile();
    if (fs.existsSync(keyFile) && !process.argv.includes('--force')) {
      throw new Error(`密钥文件已存在: ${keyFile}（如需覆盖请加 --force）`);
    }
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyFile, `${generateKeyHex()}\n`, { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
    console.log(`已生成加密密钥文件: ${keyFile}`);
    return;
  }

  if (command === 'encrypt') {
    const key = loadKeyFromFile(resolveKeyFile());
    const plaintext = await readStdin();
    if (!plaintext) throw new Error('stdin 明文不能为空');
    process.stdout.write(`${encryptSecret(plaintext, key)}\n`);
    return;
  }

  if (command === 'decrypt') {
    const key = loadKeyFromFile(resolveKeyFile());
    const ciphertext = await readStdin();
    if (!ciphertext) throw new Error('stdin 密文不能为空');
    process.stdout.write(decryptSecret(ciphertext, key));
    return;
  }

  if (command === 'hash-password') {
    const password = await readStdin();
    if (!password) throw new Error('stdin 密码不能为空');
    process.stdout.write(`${hashPassword(password)}\n`);
    return;
  }

  throw new Error(`未知命令: ${command}`);
}

main().catch((error) => {
  console.error(`错误: ${(error as Error).message}`);
  process.exit(1);
});
