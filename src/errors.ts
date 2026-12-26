import type { FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { isDbUnavailable } from './db.js';

/** Every error the API returns has the shape { error: { code, message, details? } }. */
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', message, details);
export const unauthorized = (message = 'Missing or invalid token') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You cannot do this') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) => new AppError(409, code, message, details);

const body = (code: string, message: string, details?: unknown) => ({
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

/** How often each kind of server fault happened since boot. Shown in /health; holds codes only, never messages. */
export const faults: Record<string, number> = {};
const countFault = (err: any) => {
  const kind = String(err.code ?? (isDbUnavailable(err) ? 'db_connection_lost' : err.name) ?? 'unknown').slice(0, 40);
  faults[kind] = (faults[kind] ?? 0) + 1;
};

export function registerErrorHandling(app: FastifyInstance) {
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(body('NOT_FOUND', 'Route not found')));

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send(body(err.code, err.message, err.details));
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v) => ({ path: v.instancePath, message: v.message }));
      return reply.code(400).send(body('VALIDATION_ERROR', 'Request is not valid', details));
    }
    // Errors raised by Fastify itself, such as malformed JSON or a body that is too large.
    if (err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send(body('BAD_REQUEST', err.message));
    }
    // Postgres cannot store the NUL character in text or JSON. That is bad input, not a server fault.
    if (err.code === '22P05' || err.code === '22021') {
      return reply.code(400).send(body('VALIDATION_ERROR', 'Text contains characters that cannot be stored'));
    }
    countFault(err);
    if (isDbUnavailable(err) || err.name === 'MaxRetriesPerRequestError' || err.message === 'Command timed out') {
      req.log.error({ err: err.message }, 'database unavailable');
      return reply.code(503).header('retry-after', '2').send(body('SERVICE_UNAVAILABLE', 'Please try again in a moment'));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(body('INTERNAL_ERROR', 'Something went wrong'));
  });
}
