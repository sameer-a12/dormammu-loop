import { NodeState, isFinal } from './nodeStates.js';
import { checkJsonData } from './jsonData.js';

function quoteList(values) {
  return values.map((v) => `"${v}"`).join(', ');
}

export function toPlainError(err) {
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: 'Error', message: String(err) };
}

export function defaultShouldSkip(node, parentRuns) {
  return parentRuns.some((run) => !run.followed);
}

export function getParentRuns(graph, nodeId, nodeRuns) {
  return graph.incomingEdges.get(nodeId).map(({ source, branch }) => {
    const run = nodeRuns.get(source);
    const followed = run.state === NodeState.SUCCESS && (branch === null || branch === run.branch);
    return { nodeId: source, ...run, followed };
  });
}

export function decideNode(graph, registry, nodeId, nodeRuns) {
  const parentRuns = getParentRuns(graph, nodeId, nodeRuns);
  if (!parentRuns.every((run) => isFinal(run.state))) return 'wait';

  const node = graph.nodes.get(nodeId);
  const executor = Object.hasOwn(registry, node.type) ? registry[node.type] : null;
  const shouldSkip = executor?.shouldSkip ?? defaultShouldSkip;
  return shouldSkip(node, parentRuns) ? 'skip' : 'start';
}

function buildInput(graph, nodeId, triggerId, payload, nodeRuns) {
  if (nodeId === triggerId) return structuredClone(payload);
  const parentIds = graph.parents.get(nodeId);
  if (parentIds.length === 1) return structuredClone(nodeRuns.get(parentIds[0]).output);
  const combined = {};
  for (const parentId of parentIds) {
    combined[parentId] = structuredClone(nodeRuns.get(parentId).output);
  }
  return combined;
}

export function prepareNode(graph, nodeId, { triggerId, payload, nodeRuns }) {
  let input = buildInput(graph, nodeId, triggerId, payload, nodeRuns);
  let inputError = null;
  const problems = checkJsonData(input, { label: 'input' });
  if (problems.length > 0) {
    input = null;
    inputError = { name: 'Error', message: `input must be plain JSON data: ${problems.join('; ')}` };
  }
  const parents = structuredClone(
    getParentRuns(graph, nodeId, nodeRuns).map(({ nodeId: id, state, followed, error }) => ({
      nodeId: id,
      state,
      followed,
      error,
    })),
  );
  return { input, inputError, parents };
}

function unwrapBranchResult(raw, branches) {
  const allowed = quoteList(branches);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`branching node must return { branch, output } (allowed branches: ${allowed})`);
  }
  if (!Object.hasOwn(raw, 'branch')) {
    throw new Error(`branching node returned no "branch" (allowed: ${allowed})`);
  }
  if (!branches.includes(raw.branch)) {
    throw new Error(`branching node returned undeclared branch "${String(raw.branch)}" (allowed: ${allowed})`);
  }
  return { branch: raw.branch, value: raw.output };
}

export async function executeNode(node, { nodeId, input, parents, triggers, registry, services, runId, attempt }) {
  const isTrigger = Object.hasOwn(triggers, node.type);
  let executor = null;
  let raw;
  try {
    if (isTrigger) {
      raw = await triggers[node.type].start(structuredClone(input));
    } else {
      executor = registry[node.type];
      const nodeContext = { ...services, runId, nodeId, parents, attempt };
      const config = structuredClone(node.config ?? {});
      raw = await executor.execute(structuredClone(input), config, nodeContext);
    }
  } catch (err) {
    return { ok: false, error: toPlainError(err), retryable: true };
  }

  try {
    let branch = null;
    if (executor?.branches !== undefined) {
      const result = unwrapBranchResult(raw, executor.branches);
      branch = result.branch;
      raw = result.value;
    }
    if (raw === undefined) raw = null;
    const problems = checkJsonData(raw, { label: 'output' });
    if (problems.length > 0) {
      throw new Error(`output must be plain JSON data: ${problems.join('; ')}`);
    }
    return { ok: true, output: structuredClone(raw), branch };
  } catch (err) {
    return { ok: false, error: toPlainError(err), retryable: false };
  }
}

export function finalRunStatus(states) {
  let anyFailed = false;
  for (const state of states) {
    if (!isFinal(state)) return 'running';
    if (state === NodeState.FAILED) anyFailed = true;
  }
  return anyFailed ? 'failed' : 'success';
}
