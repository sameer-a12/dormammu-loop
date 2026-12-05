
function checkConfig(config) {
  const ms = config?.ms;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return [`config.ms must be a finite number >= 0 (got ${String(ms)})`];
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
