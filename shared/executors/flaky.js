
export const flaky = Object.freeze({
  execute(input, config, context) {
    const failTimes = config?.failTimes;
    if (!Number.isInteger(failTimes) || failTimes < 0) {
      throw new Error(
        `Flaky: invalid config: "failTimes" must be an integer >= 0 (got ${JSON.stringify(failTimes)})`,
      );
    }

    const { attempt } = context;
    if (attempt <= failTimes) {
      throw new Error(`Flaky: planned failure (attempt ${attempt} of ${failTimes})`);
    }
    return input;
  },
});
