import { DRAG_MIME, GROUPS, NODE_TYPES } from './lib/nodeCatalog.js';

function startDrag(event, type) {
  event.dataTransfer.setData(DRAG_MIME, type);
  event.dataTransfer.effectAllowed = 'move';
}

export function Palette() {
  return (
    <aside className="palette">
      {GROUPS.map((group) => (
        <section key={group} className="palette__group">
          <h3 className="palette__title">{group}</h3>
          {NODE_TYPES.filter((entry) => entry.group === group).map((entry) => (
            <div
              key={entry.type}
              className="palette__item"
              draggable
              onDragStart={(event) => startDrag(event, entry.type)}
              title={entry.note ?? entry.label}
            >
              <span>{entry.label}</span>
              {entry.note && <span className="palette__note">{entry.note}</span>}
            </div>
          ))}
        </section>
      ))}
      <p className="muted palette__hint">Drag a node onto the canvas. Select a node or edge and press Delete to remove it.</p>
    </aside>
  );
}
