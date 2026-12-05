
function checkConfig(config) {
  const failTimes = config?.failTimes;
  if (!Number.isInteger(failTimes) || failTimes < 0) {
    return [`"failTimes" must be an integer >= 0 (got ${JSON.stringify(failTimes)})`];
  }
  return [];
}

export const flaky = Object.freeze({
  validateConfig: checkConfig,

  execute(input, config, context) {
    const configErrors = checkConfig(config);
    if (configErrors.length > 0) {
      throw new Error(`Flaky: invalid config: ${configErrors.join('; ')}`);
    }

    const { failTimes } = config;
    const { attempt } = context;
    if (attempt <= failTimes) {
      throw new Error(`Flaky: planned failure (attempt ${attempt} of ${failTimes})`);
    }
    return input;
  },
});
