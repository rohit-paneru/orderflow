/**
 * Structured JSON logger following 12-Factor App conventions.
 * Writes single-line JSON events to stdout/stderr for collection by FluentBit, Vector, or CloudWatch.
 */

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export class Logger {
  constructor(options = {}) {
    this.service = options.service || process.env.SERVICE_NAME || 'orderflow-service';
    this.env = options.env || process.env.APP_ENV || 'dev';
    const configuredLevel = (options.level || process.env.LOG_LEVEL || 'info').toLowerCase();
    this.minLevel = LEVELS[configuredLevel] ?? LEVELS.info;
    this.silent = Boolean(options.silent);
  }

  log(level, msg, fields = {}) {
    if (this.silent) return;
    const numericLevel = LEVELS[level] ?? LEVELS.info;
    if (numericLevel < this.minLevel) return;

    const entry = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      env: this.env,
      msg,
      ...fields,
    };

    const line = JSON.stringify(entry) + '\n';
    if (numericLevel >= LEVELS.error) {
      process.stderr.write(line);
    } else {
      process.stdout.write(line);
    }
  }

  debug(msg, fields) {
    this.log('debug', msg, fields);
  }

  info(msg, fields) {
    this.log('info', msg, fields);
  }

  warn(msg, fields) {
    this.log('warn', msg, fields);
  }

  error(msg, fields) {
    this.log('error', msg, fields);
  }
}
