import { useCallback, useMemo } from 'react';
import { Background, Controls, ReactFlow, useReactFlow } from '@xyflow/react';
import { FLOW_NODE_TYPE } from './lib/flowGraph.js';
import { DRAG_MIME, catalogEntry } from './lib/nodeCatalog.js';
import { canConnect, connectionToEdge, newNode } from './lib/editGraph.js';
import { NodeCard } from './NodeCard.jsx';

const nodeTypes = { [FLOW_NODE_TYPE]: NodeCard };
const DELETE_KEYS = ['Backspace', 'Delete'];

export function WorkflowCanvas({ nodes, edges, onNodesChange, onEdgesChange, setNodes, setEdges, cycleIds }) {
  const { screenToFlowPosition } = useReactFlow();

  const displayNodes = useMemo(
    () =>
      cycleIds.size === 0
        ? nodes
        : nodes.map((node) => (cycleIds.has(node.id) ? { ...node, className: 'node--cycle' } : node)),
    [nodes, cycleIds],
  );

  const isValidConnection = useCallback((connection) => canConnect(connection, nodes, edges).ok, [nodes, edges]);

  const onConnect = useCallback(
    (connection) => {
      setEdges((current) =>
        canConnect(connection, nodes, current).ok ? [...current, connectionToEdge(connection, nodes)] : current,
      );
    },
    [nodes, setEdges],
  );

  const onDragOver = useCallback((event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const onDrop = useCallback(
    (event) => {
      event.preventDefault();
      const type = event.dataTransfer.getData(DRAG_MIME);
      if (!catalogEntry(type)) return;
      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      setNodes((current) => [...current, newNode(type, position, current)]);
    },
    [screenToFlowPosition, setNodes],
  );

  return (
    <div className="canvas" onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow
        nodes={displayNodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        isValidConnection={isValidConnection}
        nodeTypes={nodeTypes}
        deleteKeyCode={DELETE_KEYS}
        fitView
      >
        <Background />
        <Controls />
      </ReactFlow>
    </div>
  );
}
