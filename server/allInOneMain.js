import { loadConfig, ConfigError } from './config.js';
import { DbConnectError, hideCredentials } from './db.js';
import { RedisConnectError, TRIGGER_QUEUE_NAME } from './queue.js';
import { startAllInOne } from './allInOne.js';
import { createConsoleLogger } from '../worker/nodeWorker.js';

const FORCE_EXIT_MS = 25_000;

function messageOf(err) {
  return hideCredentials(err?.message ?? String(err));
}

function describeStartupError(err) {
  if (err instanceof ConfigError) return err.message;
  if (err instanceof RedisConnectError) return err.message;
  if (err instanceof DbConnectError) {
    return `${messageOf(err)}\nCheck MONGODB_URI and the IP access list in Atlas Network Access.`;
  }
  return `${err?.name ?? 'Error'}: ${messageOf(err)}`;
}

async function main() {
  const config = loadConfig();
  const { port, stop } = await startAllInOne({ ...config, services: { logger: createConsoleLogger() } });
  console.log('Connected to MongoDB');
  console.log(`Connected to Redis at ${config.redisHost}:${config.redisPort}`);
  console.log(`Server listening on port ${port}, serving the client build`);
  console.log('Login required (Basic Auth), except webhooks');
  console.log(`Worker ready (concurrency ${config.workerConcurrency})`);
  console.log('Recovery runs at start and every 60 s');
  console.log(`Cron ticks handled on "${TRIGGER_QUEUE_NAME}"`);
  if (config.smtp) console.log(`Email via ${config.smtp.host}:${config.smtp.port}`);
  else console.warn('SMTP not configured (SMTP_USER, SMTP_PASS, EMAIL_FROM): Send Email nodes will fail');
  if (config.allowLocalHttp) console.log('Local HTTP allowed (ALLOW_LOCAL_HTTP=true): loopback only, for demos');

  async function shutdown() {
    console.log('Shutting down, waiting for jobs in progress...');
    const timer = setTimeout(() => {
      console.error('Forced exit: shutdown took too long');
      process.exit(1);
    }, FORCE_EXIT_MS);
    timer.unref();

    try {
      await stop();
      console.log('Stopped');
      process.exit(0);
    } catch (err) {
      console.error(`Error while stopping: ${messageOf(err)}`);
      process.exit(1);
    }
  }

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(describeStartupError(err));
  process.exit(1);
});
