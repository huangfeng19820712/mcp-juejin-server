type Level = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export class Logger {
  constructor(private readonly threshold: Level = 'info') {}

  private write(level: Level, message: string, extra?: unknown) {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.threshold]) return;
    const time = new Date().toISOString();
    const line = `${time} [${level.toUpperCase()}] ${message}`;
    if (level === 'error') {
      console.error(line, extra ?? '');
    } else if (level === 'warn') {
      console.warn(line, extra ?? '');
    } else {
      console.log(line, extra ?? '');
    }
  }

  debug(message: string, extra?: unknown) {
    this.write('debug', message, extra);
  }
  info(message: string, extra?: unknown) {
    this.write('info', message, extra);
  }
  warn(message: string, extra?: unknown) {
    this.write('warn', message, extra);
  }
  error(message: string, extra?: unknown) {
    this.write('error', message, extra);
  }
}
