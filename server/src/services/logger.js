const winston = require('winston');
require('winston-daily-rotate-file');
const { redactSensitiveData, redactInlineSecrets } = require('../utils/redact');

const logDir = 'logs';

const { combine, timestamp, printf, colorize, errors } = winston.format;

const logFormat = printf(({ level, message, timestamp, stack, ...meta }) => {
  const cleanMeta = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined && typeof key !== 'symbol') {
      cleanMeta[key] = value;
    }
  }
  const hasMeta = Object.keys(cleanMeta).length > 0;
  let metaSuffix = '';
  if (hasMeta) {
    try {
      metaSuffix = ` ${JSON.stringify(redactSensitiveData(cleanMeta))}`;
    } catch {
      metaSuffix = ' [unserializable meta]';
    }
  }
  const rawBody = stack || message;
  const safeBody = typeof rawBody === 'string'
    ? redactInlineSecrets(stack ? rawBody.replace(/\r/g, ' ') : rawBody.replace(/[\r\n]+/g, ' '), 4000)
    : rawBody;
  return `${timestamp} ${level}: ${safeBody}${metaSuffix}`;
});

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: combine(
    timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    errors({ stack: true }),
    logFormat
  ),
  transports: [
    new winston.transports.Console({
      format: combine(colorize(), logFormat),
    }),
    new winston.transports.DailyRotateFile({
      dirname: logDir,
      filename: 'application-%DATE%.log',
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '14d',
    }),
    new winston.transports.DailyRotateFile({
      dirname: logDir,
      filename: 'error-%DATE%.log',
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '30d',
      level: 'error',
    }),
  ],
});

module.exports = logger;
