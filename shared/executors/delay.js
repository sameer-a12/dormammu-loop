
export const MAX_DELAY_MS = 86_400_000;

function checkConfig(config) {
  const ms = config?.ms;
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_DELAY_MS) {
    return [`config.ms must be a whole number from 0 to ${MAX_DELAY_MS} (got ${String(ms)})`];
  }
  return [];
}

export const delay = Object.freeze({
  validateConfig: checkConfig,

  async execute(input, config, context) {
    const configErrors = checkConfig(config);
    if (configErrors.length > 0) {
      throw new Error(`Delay: ${configErrors.join('; ')}`);
    }
    await context.sleep(config.ms);
    return input;
  },
});
