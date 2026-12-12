export class PermanentNodeError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'PermanentNodeError';
    this.retryable = false;
  }
}

export class HttpTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`request timed out after ${timeoutMs} ms`);
    this.name = 'HttpTimeoutError';
    this.retryable = true;
  }
}

export class NodeTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`node timed out after ${timeoutMs} ms`);
    this.name = 'NodeTimeoutError';
    this.retryable = true;
  }
}
