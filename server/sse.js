export const HEARTBEAT_MS = 15_000;

export function openStream(res, { heartbeatMs = HEARTBEAT_MS } = {}) {
  let closed = false;
  let heartbeat = null;
  const listeners = [];

  function markClosed() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    for (const listener of listeners.splice(0)) listener();
  }

  const stream = {
    send(event, data) {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      if (closed) return;
      markClosed();
      res.end();
    },
    onClose(listener) {
      if (closed) listener();
      else listeners.push(listener);
    },
    isClosed: () => closed,
  };

  if (res.destroyed) {
    markClosed();
    return stream;
  }

  res.on('close', markClosed);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.flushHeaders();
  heartbeat = setInterval(() => {
    if (!closed) res.write(': ping\n\n');
  }, heartbeatMs);
  return stream;
}

export function createStreamSet() {
  const entries = new Set();
  let closing = false;

  return {
    add(entry) {
      if (closing) {
        entry.stop();
        return false;
      }
      entries.add(entry);
      return true;
    },
    delete(entry) {
      entries.delete(entry);
    },
    get size() {
      return entries.size;
    },
    get closing() {
      return closing;
    },
    async closeAll() {
      closing = true;
      await Promise.allSettled([...entries].map((entry) => entry.stop()));
    },
  };
}
