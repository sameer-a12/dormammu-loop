
export const delay = Object.freeze({
  async execute(input, config, context) {
    const ms = config?.ms;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      throw new Error(`Delay: config.ms must be a finite number >= 0 (got ${String(ms)})`);
    }
    await context.sleep(ms);
    return input;
  },
});
