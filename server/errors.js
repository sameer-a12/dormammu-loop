
export class BadRequestError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'BadRequestError';
    if (details !== undefined) this.details = details;
  }
}

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class UnauthorizedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ServiceUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'ServiceUnavailableError';
  }
}

export function isObjectIdHex(id) {
  return typeof id === 'string' && /^[0-9a-f]{24}$/i.test(id);
}
