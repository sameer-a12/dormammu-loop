import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from './config.js';
import { connectDb, disconnectDb } from './db.js';
import { startServer } from './server.js';
import { startWorker } from '../worker/nodeWorker.js';

export const CLIENT_DIST = fileURLToPath(new URL('../client/dist', import.meta.url));

async function checkClientBuild(clientDir) {
  try {
    await access(join(clientDir, 'index.html'));
  } catch {
    throw new Error('client build not found: run npm run client:build');
  }
}

export async function startAllInOne({ clientDir = CLIENT_DIST, ...options }) {
  if (!options.basicAuth) {
    throw new ConfigError(['BASIC_AUTH_USER and BASIC_AUTH_PASS must be set for npm run start:all']);
  }
  await checkClientBuild(clientDir);

  await connectDb(options.mongodbUri, { serverSelectionTimeoutMS: options.serverSelectionTimeoutMS });

  let server;
  try {
    server = await startServer({ ...options, clientDir, manageDb: false });
  } catch (err) {
    await disconnectDb().catch(() => {});
    throw err;
  }

  let worker;
  try {
    worker = await startWorker({ ...options, manageDb: false });
  } catch (err) {
    await server.stop().catch(() => {});
    await disconnectDb().catch(() => {});
    throw err;
  }

  let stopping = null;
  async function shutDown() {
    await server.stop();
    await worker.stop();
    await disconnectDb();
  }

  function stop() {
    stopping ??= shutDown();
    return stopping;
  }

  return { port: server.port, server, worker, stop };
}
