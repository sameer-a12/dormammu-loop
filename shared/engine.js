
import { buildGraph, validateGraph, GraphValidationError } from './graph.js';
import { topologicalSort, CycleError } from './topologicalSort.js';
import { NodeState, transition } from './nodeStates.js';
import { checkJsonData, checkNodeId } from './jsonData.js';
import { triggers as defaultTriggers } from './triggers/index.js';
import { executors as defaultExecutors } from './executors/index.js';
import { toPlainError, decideNode, prepareNode, executeNode, finalRunStatus } from './steps.js';
import { checkRetries } from './retries.js';

export { defaultShouldSkip } from './steps.js';

export class EngineSetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EngineSetupError';
  }
}

export class NodeUpdateError extends Error {
  constructor(nodeId, state, cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`failed to save node "${nodeId}" (${state}): ${reason}`, { cause });
    this.name = 'NodeUpdateError';
    this.nodeId = nodeId;
    this.state = state;
  }
}

export const MAX_NODES = 200;

const silentLogger = Object.freeze({ info() {}, warn() {}, error() {} });
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const noUpdate = async () => {};

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPosition(value) {
  return isPlainObject(value) && Number.isFinite(value.x) && Number.isFinite(value.y);
}

function quoteList(values) {
  return values.map((v) => `"${v}"`).join(', ');
}

function checkSetup(triggers, registry) {
  for (const [type, trigger] of Object.entries(triggers)) {
    if (Object.hasOwn(registry, type)) {
      throw new EngineSetupError(`type "${type}" is both a trigger and an executor`);
    }
    if (typeof trigger?.start !== 'function') {
      throw new EngineSetupError(`trigger "${type}" has no start() function`);
    }
    if (trigger.validateConfig !== undefined && typeof trigger.validateConfig !== 'function') {
      throw new EngineSetupError(`trigger "${type}": "validateConfig" must be a function`);
    }
  }
  for (const [type, executor] of Object.entries(registry)) {
    if (typeof executor?.execute !== 'function') {
      throw new EngineSetupError(`executor "${type}" has no execute() function`);
    }
    if (executor.validateConfig !== undefined && typeof executor.validateConfig !== 'function') {
      throw new EngineSetupError(`executor "${type}": "validateConfig" must be a function`);
    }
    const { branches, minParents } = executor;
    if (branches !== undefined) {
      const valid =
        Array.isArray(branches) &&
        branches.length > 0 &&
        branches.every(isNonEmptyString) &&
        new Set(branches).size === branches.length;
      if (!valid) {
        throw new EngineSetupError(
          `executor "${type}": "branches" must be a non-empty array of unique non-empty strings`,
        );
      }
    }
    if (minParents !== undefined && !(Number.isInteger(minParents) && minParents >= 1)) {
      throw new EngineSetupError(`executor "${type}": "minParents" must be an integer >= 1`);
    }
  }
}

function checkWorkflow(graph, triggers, registry) {
  const errors = [];
  const triggerIds = [];
  const isKnown = (type) => Object.hasOwn(triggers, type) || Object.hasOwn(registry, type);
  const branchesOf = (type) => (Object.hasOwn(registry, type) ? registry[type].branches ?? null : null);

  for (const [id, node] of graph.nodes) {
    const isTrigger = Object.hasOwn(triggers, node.type);
    const isExecutor = Object.hasOwn(registry, node.type);
    const parentCount = graph.parents.get(id).length;

    if (!isTrigger && !isExecutor) {
      errors.push(`node "${id}": unknown type "${node.type}"`);
    } else if (isTrigger) {
      triggerIds.push(id);
      if (parentCount > 0) errors.push(`node "${id}": trigger "${node.type}" must not have parents`);
    } else if (parentCount === 0) {
      errors.push(`node "${id}": has no parents but is not a trigger`);
    }

    const minParents = isExecutor ? registry[node.type].minParents : undefined;
    if (minParents !== undefined && parentCount > 0 && parentCount < minParents) {
      errors.push(
        `node "${id}": type "${node.type}" needs at least ${minParents} parents (found ${parentCount})`,
      );
    }

    for (const { source, branch } of graph.incomingEdges.get(id)) {
      const sourceType = graph.nodes.get(source).type;
      if (!isKnown(sourceType)) continue;
      const declared = branchesOf(sourceType);
      const where = `edge "${source}" -> "${id}"`;
      if (declared === null) {
        if (branch !== null) {
          errors.push(`${where}: has branch "${branch}" but "${source}" (${sourceType}) does not branch`);
        }
      } else if (branch === null) {
        errors.push(`${where}: needs a "branch" label (one of ${quoteList(declared)})`);
      } else if (!declared.includes(branch)) {
        errors.push(`${where}: unknown branch "${branch}" (allowed: ${quoteList(declared)})`);
      }
    }
  }

  if (triggerIds.length !== 1) {
    const found = triggerIds.length === 0 ? 'none' : triggerIds.map((id) => `"${id}"`).join(', ');
    errors.push(`workflow must have exactly one trigger node (found ${triggerIds.length}: ${found})`);
  }

  return { errors, triggerId: triggerIds[0] ?? null };
}

function checkShape(graphJson) {
  const errors = validateGraph(graphJson);
  if (!isPlainObject(graphJson)) return errors;

  if (Array.isArray(graphJson.nodes)) {
    if (graphJson.nodes.length > MAX_NODES) {
      errors.push(`nodes: too many (${graphJson.nodes.length}, max ${MAX_NODES})`);
    }
    graphJson.nodes.forEach((node, i) => {
      if (isPlainObject(node) && node.position !== undefined && !isPosition(node.position)) {
        errors.push(`nodes[${i}]: "position" must be an object with finite numbers "x" and "y"`);
      }
      if (!isNonEmptyString(node?.id)) return;
      const problem = checkNodeId(node.id);
      if (problem) errors.push(`nodes[${i}]: id "${node.id}" ${problem}`);
    });
  }
  errors.push(...checkJsonData(graphJson, { label: 'graph' }));
  return errors;
}

function inspectWorkflow(graphJson, triggers, registry) {
  checkSetup(triggers, registry);

  const errors = checkShape(graphJson);
  if (errors.length > 0) return { errors, cycleError: null };

  const graph = buildGraph(graphJson);

  let order = null;
  let cycleError = null;
  try {
    order = topologicalSort(graph);
  } catch (err) {
    if (!(err instanceof CycleError)) throw err;
    cycleError = err;
    errors.push(...err.errors);
  }

  const checked = checkWorkflow(graph, triggers, registry);
  errors.push(...checked.errors);

  for (const [id, node] of graph.nodes) {
    const handler = Object.hasOwn(triggers, node.type)
      ? triggers[node.type]
      : Object.hasOwn(registry, node.type)
        ? registry[node.type]
        : null;
    const problems = [...checkRetries(node.config ?? {})];
    if (handler?.validateConfig) problems.push(...handler.validateConfig(node.config ?? {}));
    for (const problem of problems) {
      errors.push(`node "${id}": invalid config: ${problem}`);
    }
  }

  return { errors, cycleError, graph, order, triggerId: checked.triggerId };
}

export function validateWorkflow(graphJson, options = {}) {
  const { registry = defaultExecutors, triggers = defaultTriggers } = options;
  return inspectWorkflow(graphJson, triggers, registry).errors;
}

export function prepareWorkflow(graphJson, options = {}) {
  const { registry = defaultExecutors, triggers = defaultTriggers } = options;
  const { errors, cycleError, graph, order, triggerId } = inspectWorkflow(graphJson, triggers, registry);
  if (cycleError) throw cycleError;
  if (errors.length > 0) throw new GraphValidationError(errors);
  return { graph, order, triggerId };
}

function newNodeRun() {
  return {
    state: NodeState.PENDING,
    input: null,
    output: null,
    error: null,
    branch: null,
    startedAt: null,
    finishedAt: null,
  };
}

export async function runWorkflow(graphJson, options = {}) {
  const {
    input,
    context = {},
    registry = defaultExecutors,
    triggers = defaultTriggers,
    runId = globalThis.crypto.randomUUID(),
    onNodeUpdate = noUpdate,
  } = options;

  const { graph, order, triggerId } = prepareWorkflow(graphJson, { registry, triggers });

  if (typeof onNodeUpdate !== 'function') {
    throw new TypeError('onNodeUpdate must be a function');
  }

  if (input !== undefined) {
    const problems = checkJsonData(input, { label: 'input' });
    if (problems.length > 0) {
      throw new TypeError(`run input must be plain JSON data: ${problems.join('; ')}`);
    }
  }
  const payload = input === undefined ? null : structuredClone(input);

  const services = { logger: silentLogger, sleep: realSleep, ...context };
  const { logger } = services;
  const position = new Map(order.map((id, i) => [id, i]));

  
  const nodeRuns = new Map(order.map((id) => [id, newNodeRun()]));
  const claimed = new Set();
  let unfinished = order.length;

  return new Promise((resolve, reject) => {
    let stopped = false;

    function stop(err) {
      if (stopped) return;
      stopped = true;
      logger.error(`run ${runId}: engine error, run stopped`, { error: toPlainError(err) });
      reject(err);
    }

    async function save(id, changes) {
      if (stopped) return false;
      const current = nodeRuns.get(id);
      const next = { ...current, ...changes, state: transition(current.state, changes.state) };
      try {
        await onNodeUpdate(structuredClone({ runId, nodeId: id, ...next }));
      } catch (err) {
        throw new NodeUpdateError(id, next.state, err);
      }
      if (stopped) return false;
      nodeRuns.set(id, next);
      logger.info(`node ${id}: ${next.state}`, { runId, nodeId: id });
      return true;
    }

    function finishIfDone() {
      if (stopped || unfinished > 0) return;
      const status = finalRunStatus([...nodeRuns.values()].map((run) => run.state));
      logger.info(`run ${runId}: ${status}`, { runId });
      resolve({
        status,
        nodeRuns: Object.fromEntries(order.map((id) => [id, nodeRuns.get(id)])),
      });
    }

    function afterFinal(id) {
      unfinished -= 1;
      evaluate(graph.children.get(id));
      finishIfDone();
    }

    async function skipNode(id) {
      if (!(await save(id, { state: NodeState.SKIPPED, finishedAt: new Date() }))) return;
      afterFinal(id);
    }

    async function runNode(id) {
      const node = graph.nodes.get(id);
      const { input, inputError, parents } = prepareNode(graph, id, { triggerId, payload, nodeRuns });

      if (!(await save(id, { state: NodeState.RUNNING, startedAt: new Date(), input }))) return;

      const result = inputError
        ? { ok: false, error: inputError }
        : await executeNode(node, { nodeId: id, input, parents, triggers, registry, services, runId, attempt: 1 });
      if (stopped) return;

      const changes = result.ok
        ? { state: NodeState.SUCCESS, output: result.output, branch: result.branch, finishedAt: new Date() }
        : { state: NodeState.FAILED, error: result.error, finishedAt: new Date() };
      if (!(await save(id, changes))) return;
      afterFinal(id);
    }

    function evaluate(candidateIds) {
      const queue = [...candidateIds];
      const toSkip = [];
      const toStart = [];

      while (queue.length > 0) {
        const id = queue.shift();
        if (claimed.has(id)) continue;

        const decision = decideNode(graph, registry, id, nodeRuns);
        if (decision === 'wait') continue;

        claimed.add(id);
        if (decision === 'skip') toSkip.push(id);
        else toStart.push(id);
      }

      const byPosition = (a, b) => position.get(a) - position.get(b);
      for (const id of toSkip.sort(byPosition)) skipNode(id).catch(stop);
      for (const id of toStart.sort(byPosition)) runNode(id).catch(stop);
    }

    try {
      evaluate([triggerId]);
    } catch (err) {
      stop(err);
    }
  });
}
