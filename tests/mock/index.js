import { startMockApi } from './mockApi.js';

const MOCK_API_PORT = 4001;

async function main() {
  const { url, close } = await startMockApi({ port: MOCK_API_PORT });
  console.log(`Mock API listening on ${url}`);

  async function shutdown() {
    try {
      await close();
      console.log('Stopped');
      process.exit(0);
    } catch (err) {
      console.error(`Error while stopping: ${err?.message ?? String(err)}`);
      process.exit(1);
    }
  }

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`${err?.name ?? 'Error'}: ${err?.message ?? String(err)}`);
  process.exit(1);
});
