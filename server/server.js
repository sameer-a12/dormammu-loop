import http from 'node:http';
import { connectDb, disconnectDb } from './db.js';
import { createApp } from './app.js';

const FORCE_CLOSE_MS = 10_000;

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

export async function startServer({ port, mongodbUri, serverSelectionTimeoutMS }) {
  await connectDb(mongodbUri, { serverSelectionTimeoutMS });

  const server = http.createServer(createApp());
  try {
    await listen(server, port);
  } catch (err) {
    await disconnectDb().catch(() => {});
    throw err;
  }

  let stopping = null;
  function stop() {
    stopping ??= close(server).then(() => disconnectDb());
    return stopping;
  }

  return { server, port: server.address().port, stop };
}
