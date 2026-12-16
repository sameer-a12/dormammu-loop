import { Handle, Position } from '@xyflow/react';
import { branchHandlesOf, isTriggerType, labelOf } from './lib/nodeCatalog.js';
import { badgeText } from './lib/runState.js';

const formatTime = (iso) => new Date(iso).toLocaleTimeString();

function cardClass(trigger, run) {
  const classes = ['node-card'];
  if (trigger) classes.push('node-card--trigger');
  if (run) classes.push(run.stateClass);
  return classes.join(' ');
}

export function NodeCard({ id, data }) {
  const branches = branchHandlesOf(data.nodeType);
  const trigger = isTriggerType(data.nodeType);
  const run = data.run ?? null;

  return (
    <div className={cardClass(trigger, run)}>
      {!trigger && <Handle type="target" position={Position.Left} />}
      <div className="node-card__type">{labelOf(data.nodeType)}</div>
      <div className="node-card__id">{id}</div>
      {run && run.badges.length > 0 && (
        <div className="node-card__badges">
          {run.badges.map((badge) => (
            <span key={badge.kind} className={`badge badge--${badge.kind}`}>
              {badgeText(badge, formatTime)}
            </span>
          ))}
        </div>
      )}
      {branches === null ? (
        <Handle type="source" position={Position.Right} />
      ) : (
        branches.map((branch, index) => (
          <Handle
            key={branch}
            id={branch}
            type="source"
            position={Position.Right}
            style={{ top: `${((index + 1) * 100) / (branches.length + 1)}%` }}
          >
            <span className="node-card__branch">{branch}</span>
          </Handle>
        ))
      )}
    </div>
  );
}
