import http from 'node:http';
import { connectDb, disconnectDb } from './db.js';
import { createApp } from './app.js';
import { createQueue, checkRedis, QUEUE_NAME, TRIGGER_QUEUE_NAME } from './queue.js';
import { syncAllSchedules, ScheduleSyncError } from './services/scheduleService.js';
import { createStreamSet } from './sse.js';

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
  queueName = QUEUE_NAME,
  triggerQueueName = TRIGGER_QUEUE_NAME,
  basicAuth = null,
  clientDir = null,
  manageDb = true,
}) {
  if (manageDb) await connectDb(mongodbUri, { serverSelectionTimeoutMS });

  const redis = { host: redisHost, port: redisPort };
  const queue = createQueue({ ...redis, name: queueName, failFast: true });
  const triggerQueue = createQueue({ ...redis, name: triggerQueueName, failFast: true });
  async function undoStart() {
    await queue.close().catch(() => {});
    await triggerQueue.close().catch(() => {});
    if (manageDb) await disconnectDb().catch(() => {});
  }

  const streams = createStreamSet();
  let server;
  try {
    await checkRedis(queue, { ...redis, timeoutMs: redisTimeoutMS });
    await checkRedis(triggerQueue, { ...redis, timeoutMs: redisTimeoutMS });
    try {
      await syncAllSchedules(triggerQueue);
    } catch (err) {
      throw new ScheduleSyncError(err);
    }
    server = http.createServer(createApp({ queue, triggerQueue, streams, basicAuth, clientDir }));
    await listen(server, port);
  } catch (err) {
    await undoStart();
    throw err;
  }

  let stopping = null;
  async function shutDown() {
    const closed = close(server);
    closed.catch(() => {});
    await streams.closeAll();
    server.closeIdleConnections();
    await closed;
    await queue.close();
    await triggerQueue.close();
    if (manageDb) await disconnectDb();
  }

  function stop() {
    stopping ??= shutDown();
    return stopping;
  }

  return { server, port: server.address().port, queue, triggerQueue, stop };
}
