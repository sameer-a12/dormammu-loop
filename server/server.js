import http from 'node:http';
import { connectDb, disconnectDb } from './db.js';
import { createApp } from './app.js';
import { createQueue, checkRedis } from './queue.js';

const FORCE_CLOSE_MS = 10_000;
const REDIS_TIMEOUT_MS = 5_000;

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      server.off('error', reject);
      resolve();
    });
    server.listen(port);
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => server.closeAllConnections(), FORCE_CLOSE_MS);
    timer.unref();
    server.close((err) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    });
  });
}

export async function startServer({
  port,
  mongodbUri,
  serverSelectionTimeoutMS,
  redisHost,
  redisPort,
  redisTimeoutMS = REDIS_TIMEOUT_MS,
}) {
  await connectDb(mongodbUri, { serverSelectionTimeoutMS });

  const queue = createQueue({ host: redisHost, port: redisPort, failFast: true });
  async function undoStart() {
    await queue.close().catch(() => {});
    await disconnectDb().catch(() => {});
  }

  let server;
  try {
    await checkRedis(queue, { host: redisHost, port: redisPort, timeoutMs: redisTimeoutMS });
    server = http.createServer(createApp({ queue }));
    await listen(server, port);
  } catch (err) {
    await undoStart();
    throw err;
  }

  let stopping = null;
  function stop() {
    stopping ??= close(server)
      .then(() => queue.close())
      .then(() => disconnectDb());
    return stopping;
  }

  return { server, port: server.address().port, queue, stop };
}
