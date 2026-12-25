import fs from 'node:fs';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { ensureRuntimeDirs, loadConfig } from './config.js';
import { Logger } from './log.js';
import { AppDatabase } from './db.js';
import { RepoService } from './repo.js';
import { LlmService } from './llm.js';
import { JobQueue } from './jobs.js';
import { JuejinLoginManager, JuejinPublisher } from '../core/juejin.js';
import { registerAuthGuard, registerAuthRoutes } from './auth.js';
import { registerApiRoutes } from './routes.js';
import { HttpError } from './errors.js';

async function main(): Promise<void> {
  const config = loadConfig();
  await ensureRuntimeDirs(config);
  const log = new Logger(config.logLevel);

  const repo = new RepoService(config, log);
  try {
    await repo.init();
  } catch (error) {
    log.error((error as Error).message);
    process.exit(1);
  }

  const db = new AppDatabase(config.dbPath);
  const llm = new LlmService(config, log);
  const publisher = new JuejinPublisher(config, log);
  const jobs = new JobQueue(config, db, repo, publisher, log);
  jobs.init();
  const loginManager = new JuejinLoginManager(config, log);

  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: false,
  });

  await app.register(fastifyCookie);

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    const contentType = String(reply.getHeader('content-type') || '');
    if (contentType.includes('text/html')) {
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      );
    }
    return payload;
  });

  registerAuthGuard(app, config);
  registerAuthRoutes(app, config);
  registerApiRoutes(app, {
    config,
    repo,
    db,
    llm,
    jobs,
    loginManager,
    log,
  });

  const hasWeb = fs.existsSync(config.webDistDir) && fs.existsSync(`${config.webDistDir}/index.html`);
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      cacheControl: true,
      maxAge: '5m',
    });
  } else {
    log.warn(`前端尚未构建，未找到 ${config.webDistDir}/index.html`);
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: '接口不存在' });
    }
    if (hasWeb && (request.method === 'GET' || request.method === 'HEAD')) {
      return reply.type('text/html; charset=utf-8').sendFile('index.html');
    }
    return reply.code(404).type('text/plain; charset=utf-8').send('前端资源尚未构建，请先执行 npm run build');
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: (error as Error).message });
    }
    log.error(`请求处理失败 ${request.method} ${request.url}: ${(error as Error).message}`);
    return reply.code(500).send({ error: '服务器内部错误，请查看服务日志' });
  });

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    log.error(`服务启动失败: ${(error as Error).message}`);
    process.exit(1);
  }

  log.info('================================================');
  log.info(`博客发布服务已启动: http://${config.host}:${config.port}`);
  log.info(`博客仓库目录: ${config.blogRepoDir}`);
  log.info(`数据目录: ${config.dataDir}`);
  log.info(`本地大模型: ${config.llmBaseUrl} (model=${config.llmModel})`);
  log.info(`Git 自动同步: ${config.blogGitSync ? `开启 (branch=${config.blogBranch})` : '关闭'}`);
  log.info('================================================');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`收到 ${signal}，正在关闭服务...`);
    try {
      await app.close();
    } catch {
      // ignore
    }
    await loginManager.shutdown();
    db.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('服务启动异常:', error);
  process.exit(1);
});
