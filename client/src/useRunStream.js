import { useEffect, useReducer } from 'react';
import { runEventsPath } from './api.js';
import { initialStreamState, streamReducer } from './lib/runState.js';

const EVENT_NAMES = ['snapshot', 'node', 'run', 'end'];

export function useRunStream(runId) {
  const [state, dispatch] = useReducer(streamReducer, undefined, initialStreamState);

  useEffect(() => {
    let active = true;
    const es = new EventSource(runEventsPath(runId));

    for (const name of EVENT_NAMES) {
      es.addEventListener(name, (message) => {
        if (!active) return;
        let data;
        try {
          data = JSON.parse(message.data);
        } catch {
          return;
        }
        dispatch({ type: 'event', event: name, data });
        if (name === 'end') es.close();
      });
    }
    es.onopen = () => {
      if (active) dispatch({ type: 'signal', signal: { type: 'open' } });
    };
    es.onerror = () => {
      if (active) dispatch({ type: 'signal', signal: { type: 'error', readyState: es.readyState } });
    };

    return () => {
      active = false;
      es.close();
    };
  }, [runId]);

  return state;
}
