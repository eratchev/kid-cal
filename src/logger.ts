import pino, { stdSerializers } from 'pino';
import { getConfig } from './config.js';

// Fields pino's err serializer derives itself, plus `name` and `code`, which some
// errors (DOMException) only expose as inherited getters.
const KEPT_FIELDS = new Set(['type', 'message', 'stack', 'aggregateErrors', 'name', 'code']);

/**
 * pino's err serializer copies every key `for...in` finds, inherited ones included,
 * so a DOMException (e.g. a fetch timeout) drags in its ~25 legacy constants
 * (INDEX_SIZE_ERR, ...). Keep the derived fields and the error's own properties only.
 */
export function serializeError(value: unknown): unknown {
  // pino returns non-error-like values (no string `message`) unchanged.
  const serialized = stdSerializers.err(value as Error) as unknown;
  if (serialized === value) return value;
  const fields = serialized as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!KEPT_FIELDS.has(key) && !Object.hasOwn(value as object, key)) delete fields[key];
  }
  return fields;
}

let _logger: pino.Logger | null = null;

export function getLogger(): pino.Logger {
  if (!_logger) {
    const config = getConfig();
    _logger = pino({
      level: config.LOG_LEVEL,
      // Call sites log errors as `{ error }`. pino only serializes the `err` key by default,
      // so without this a plain Error (no enumerable properties) is logged as `{}`.
      serializers: { error: serializeError },
      transport: {
        target: 'pino/file',
        options: { destination: 1 }, // stdout
      },
    });
  }
  return _logger;
}
