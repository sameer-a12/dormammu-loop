
import { buildGraph, GraphValidationError } from './graph.js';
import { topologicalSort } from './topologicalSort.js';
import { NodeState, transition, isFinal } from './nodeStates.js';
import { triggers as defaultTriggers } from './triggers/index.js';
import { executors as defaultExecutors } from './executors/index.js';

export class EngineSetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EngineSetupError';
  }
}

const silentLogger = Object.freeze({ info() {}, warn() {}, error() {} });
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function defaultShouldSkip(node, parentRuns) {
  return parentRuns.some(
    (run) => run.state === NodeState.FAILED || run.state === NodeState.SKIPPED,
  );
}

function checkSetup(triggers, registry) {
  for (const [type, trigger] of Object.entries(triggers)) {
    if (Object.hasOwn(registry, type)) {
      throw new EngineSetupError(`type "${type}" is both a trigger and an executor`);
    }
    if (typeof trigger?.start !== 'function') {
      throw new EngineSetupError(`trigger "${type}" has no start() function`);
    }
  }
  for (const [type, executor] of Object.entries(registry)) {
    if (typeof executor?.execute !== 'function') {
      throw new EngineSetupError(`executor "${type}" has no execute() function`);
    }
  }
}

function checkWorkflow(graph, triggers, registry) {
  const errors = [];
  const triggerIds = [];

  for (const [id, node] of graph.nodes) {
    const isTrigger = Object.hasOwn(triggers, node.type);
    const isExecutor = Object.hasOwn(registry, node.type);
    const hasParents = graph.parents.get(id).length > 0;

    if (!isTrigger && !isExecutor) {
      errors.push(`node "${id}": unknown type "${node.type}"`);
    } else if (isTrigger) {
      triggerIds.push(id);
      if (hasParents) errors.push(`node "${id}": trigger "${node.type}" must not have parents`);
    } else if (!hasParents) {
      errors.push(`node "${id}": has no parents but is not a trigger`);
    }
  }

  if (triggerIds.length !== 1) {
    const found = triggerIds.length === 0 ? 'none' : triggerIds.map((id) => `"${id}"`).join(', ');
    errors.push(`workflow must have exactly one trigger node (found ${triggerIds.length}: ${found})`);
  }

  if (errors.length > 0) throw new GraphValidationError(errors);
  return triggerIds[0];
}

function toPlainError(err) {
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: 'Error', message: String(err) };
}

function newNodeRun() {
  return {
    state: NodeState.PENDING,
    input: null,
    output: null,
    error: null,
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
  } = options;

  checkSetup(triggers, registry);
  const graph = buildGraph(graphJson); 
  const order = topologicalSort(graph); 
  const triggerId = checkWorkflow(graph, triggers, registry);

  let payload;
  try {
    payload = structuredClone(input);
  } catch (err) {
    throw new TypeError(`run input must be plain JSON data (${err.message})`);
  }

  const services = { logger: silentLogger, sleep: realSleep, ...context };
  const { logger } = services;
  const position = new Map(order.map((id, i) => [id, i]));

  const nodeRuns = new Map(order.map((id) => [id, newNodeRun()]));
  let unfinished = order.length;

  return new Promise((resolve, reject) => {
    let crashed = false;

    function crash(err) {
      if (crashed) return;
      crashed = true;
      logger.error(`run ${runId}: engine error, run stopped`, { error: toPlainError(err) });
      reject(err);
    }

    function setState(id, to) {
      const run = nodeRuns.get(id);
      run.state = transition(run.state, to); 
      logger.info(`node ${id}: ${to}`, { runId, nodeId: id });
    }

    function buildInput(id) {
      if (id === triggerId) return structuredClone(payload);
      const parentIds = graph.parents.get(id);
      if (parentIds.length === 1) return structuredClone(nodeRuns.get(parentIds[0]).output);
      const combined = {};
      for (const parentId of parentIds) {
        combined[parentId] = structuredClone(nodeRuns.get(parentId).output);
      }
      return combined;
    }

    async function callNode(id, node, run) {
      try {
        let raw;
        if (Object.hasOwn(triggers, node.type)) {
          raw = await triggers[node.type].start(structuredClone(run.input));
        } else {
          const nodeContext = { ...services, runId, nodeId: id };
          const config = structuredClone(node.config ?? {});
          raw = await registry[node.type].execute(structuredClone(run.input), config, nodeContext);
        }
        let output;
        try {
          output = structuredClone(raw);
        } catch (err) {
          throw new Error(`output must be plain JSON data (${err.message})`);
        }
        return { ok: true, output };
      } catch (err) {
        return { ok: false, error: toPlainError(err) };
      }
    }

    function finishIfDone() {
      if (crashed || unfinished > 0) return;
      const anyFailed = [...nodeRuns.values()].some((run) => run.state === NodeState.FAILED);
      const status = anyFailed ? 'failed' : 'success';
      logger.info(`run ${runId}: ${status}`, { runId });
      resolve({
        status,
        nodeRuns: Object.fromEntries(order.map((id) => [id, nodeRuns.get(id)])),
      });
    }

    function markSkipped(id) {
      setState(id, NodeState.SKIPPED);
      nodeRuns.get(id).finishedAt = new Date();
      unfinished -= 1;
    }

    function startNode(id) {
      const node = graph.nodes.get(id);
      const run = nodeRuns.get(id);
      setState(id, NodeState.RUNNING);
      run.startedAt = new Date();
      run.input = buildInput(id);

      callNode(id, node, run)
        .then((result) => {
          if (crashed) return;
          if (result.ok) {
            run.output = result.output;
            setState(id, NodeState.SUCCESS);
          } else {
            run.error = result.error;
            setState(id, NodeState.FAILED);
          }
          run.finishedAt = new Date();
          unfinished -= 1;
          evaluate(graph.children.get(id));
          finishIfDone();
        })
        .catch(crash);
    }

    function evaluate(candidateIds) {
      const queue = [...candidateIds];
      const ready = new Set();

      while (queue.length > 0) {
        const id = queue.shift();
        if (ready.has(id) || nodeRuns.get(id).state !== NodeState.PENDING) continue;

        const parentRuns = graph.parents.get(id).map((parentId) => ({
          nodeId: parentId,
          ...nodeRuns.get(parentId),
        }));
        if (!parentRuns.every((run) => isFinal(run.state))) continue; 

        const node = graph.nodes.get(id);
        const executor = Object.hasOwn(registry, node.type) ? registry[node.type] : null;
        const shouldSkip = executor?.shouldSkip ?? defaultShouldSkip;

        if (shouldSkip(node, parentRuns)) {
          markSkipped(id);
          queue.push(...graph.children.get(id));
        } else {
          ready.add(id);
        }
      }

      const toStart = [...ready].sort((a, b) => position.get(a) - position.get(b));
      for (const id of toStart) startNode(id);
    }

    try {
      evaluate([triggerId]);
      finishIfDone();
    } catch (err) {
      crash(err);
    }
  });
}
