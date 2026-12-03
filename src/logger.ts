import pino, { stdSerializers } from 'pino';
import { getConfig } from './config.js';

let _logger: pino.Logger | null = null;

export function getLogger(): pino.Logger {
  if (!_logger) {
    const config = getConfig();
    _logger = pino({
      level: config.LOG_LEVEL,
      // Call sites log errors as `{ error }`. pino only serializes the `err` key by default,
      // so without this a plain Error (no enumerable properties) is logged as `{}`.
      serializers: { error: stdSerializers.err },
      transport: {
        target: 'pino/file',
        options: { destination: 1 }, // stdout
      },
    });
  }
  return _logger;
}
