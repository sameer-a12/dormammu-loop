import { useEffect, useMemo, useState } from 'react';
import { Background, Controls, ReactFlow, ReactFlowProvider, useNodesState } from '@xyflow/react';
import { getRun } from './api.js';
import { ErrorBox } from './ErrorBox.jsx';
import { FLOW_NODE_TYPE } from './lib/flowGraph.js';
import { payloadsOf, runDisplayNodes, runGraph } from './lib/runGraph.js';
import { NodeCard } from './NodeCard.jsx';
import { RunDetails } from './RunDetails.jsx';
import { useRunStream } from './useRunStream.js';

const nodeTypes = { [FLOW_NODE_TYPE]: NodeCard };

function statusText(status, runStatus) {
  switch (status) {
    case 'live':
      return 'Live';
    case 'reconnecting':
      return 'Connection lost, reconnecting…';
    case 'stopped':
      return 'Live updates stopped. Go back and open the run again.';
    case 'ended':
      return `Finished: ${runStatus}`;
    default:
      return 'Connecting…';
  }
}

function RunCanvas({ graph, stream, selectedId, onSelect }) {
  const [baseNodes, , onNodesChange] = useNodesState(graph.nodes);
  const displayNodes = useMemo(
    () => runDisplayNodes(baseNodes, stream.run, graph.meta, selectedId),
    [baseNodes, stream.run, graph.meta, selectedId],
  );

  return (
    <div className="canvas">
      <ReactFlow
        nodes={displayNodes}
        edges={graph.edges}
        onNodesChange={onNodesChange}
        nodeTypes={nodeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        onNodeClick={(event, node) => onSelect(node.id)}
        onPaneClick={() => onSelect(null)}
        fitView
      >
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}

function RunViewInner({ runId, onBack }) {
  const stream = useRunStream(runId);
  const ended = stream.run.ended;
  const [graph, setGraph] = useState(null);
  const [payloads, setPayloads] = useState(null);
  const [error, setError] = useState(null);
  const [selectedId, setSelectedId] = useState(null);

  useEffect(() => {
    let active = true;
    getRun(runId)
      .then((response) => {
        if (!active) return;
        setGraph((current) => current ?? runGraph(response.run));
        setPayloads(payloadsOf(response));
        setError(null);
      })
      .catch((err) => active && setError(err));
    return () => {
      active = false;
    };
  }, [runId, ended]);

  const run = stream.run.run;

  return (
    <div className="run-view">
      <div className="run-view__header">
        <button type="button" className="button" onClick={onBack}>
          Back to editor
        </button>
        <span className="run-view__title">Run {runId}</span>
        {run && (
          <span className="muted">
            {run.trigger ?? 'manual'} · started {run.startedAt ? new Date(run.startedAt).toLocaleString() : '—'}
          </span>
        )}
        <span className={`run-view__status run-view__status--${stream.status}`}>
          {statusText(stream.status, run?.status)}
        </span>
      </div>
      <ErrorBox error={error} />
      <div className="editor__body">
        {graph === null ? (
          <p className="muted center">Loading the run…</p>
        ) : (
          <RunCanvas graph={graph} stream={stream} selectedId={selectedId} onSelect={setSelectedId} />
        )}
        <aside className="panel panel--wide">
          <RunDetails state={stream.run} meta={graph?.meta ?? new Map()} payloads={payloads} selectedId={selectedId} />
        </aside>
      </div>
    </div>
  );
}

export function RunView(props) {
  return (
    <ReactFlowProvider>
      <RunViewInner {...props} />
    </ReactFlowProvider>
  );
}
