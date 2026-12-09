export const DEFAULT_RETRIES = 3;
export const MAX_RETRIES = 10;

export function checkRetries(config) {
  if (config === null || typeof config !== 'object' || !Object.hasOwn(config, 'retries')) return [];
  const { retries } = config;
  if (Number.isInteger(retries) && retries >= 0 && retries <= MAX_RETRIES) return [];
  return [`"retries" must be a whole number from 0 to ${MAX_RETRIES} (got ${JSON.stringify(retries)})`];
}

export function attemptsFor(node) {
  const retries = node?.config?.retries;
  return (Number.isInteger(retries) ? retries : DEFAULT_RETRIES) + 1;
}
