import mongoose from 'mongoose';
import { BadRequestError, NotFoundError, UnauthorizedError, ServiceUnavailableError } from '../errors.js';
import { hideCredentials } from '../db.js';

function send(res, status, code, message, details) {
  const error = details === undefined ? { code, message } : { code, message, details };
  res.status(status).json({ error });
}

function logError(err) {
  console.error(`${err?.name ?? 'Error'}: ${hideCredentials(err?.message ?? String(err))}`);
}

export function notFoundHandler(req, res) {
  send(res, 404, 'ROUTE_NOT_FOUND', 'route not found');
}

export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof BadRequestError) return send(res, 400, 'BAD_REQUEST', err.message, err.details);
  if (err instanceof NotFoundError) return send(res, 404, 'NOT_FOUND', err.message);
  if (err instanceof UnauthorizedError) return send(res, 401, 'UNAUTHORIZED', err.message);
  if (err instanceof ServiceUnavailableError) {
    logError(err.cause ?? err);
    return send(res, 503, 'SERVICE_UNAVAILABLE', err.message);
  }
  if (err?.type === 'entity.parse.failed') {
    return send(res, 400, 'INVALID_JSON', 'request body is not valid JSON');
  }
  if (err?.type === 'entity.too.large') {
    return send(res, 413, 'PAYLOAD_TOO_LARGE', 'request body is too large (max 2 MB)');
  }
  if (err instanceof mongoose.Error.ValidationError) {
    const details = Object.values(err.errors).map((e) => e.message);
    return send(res, 400, 'VALIDATION_ERROR', 'invalid data', details);
  }
  if (err?.expose === true && err.status >= 400 && err.status < 500) {
    return send(res, err.status, 'BAD_REQUEST', err.message);
  }

  logError(err);
  return send(res, 500, 'INTERNAL_ERROR', 'internal server error');
}
