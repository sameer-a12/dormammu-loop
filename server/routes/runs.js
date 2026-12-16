import { Router } from 'express';
import { getRun } from '../services/runService.js';
import { readRunState, diffRunState, openingEvents } from '../services/runEvents.js';
import { openStream, HEARTBEAT_MS } from '../sse.js';
import { errorText } from '../models/logEntry.js';
import { NotFoundError } from '../errors.js';
import { toApi } from '../toApi.js';

export const STREAM_POLL_MS = 500;

function followRun(runId, initial, stream, { streams, pollMs }) {
  let previous = initial;
  let stopped = false;
  let timer = null;
  let polling = null;

  function halt() {
    stopped = true;
    clearTimeout(timer);
    timer = null;
    streams.delete(entry);
  }

  function finish() {
    halt();
    stream.close();
  }

  async function poll() {
    try {
      const current = await readRunState(runId);
      if (stopped) return;
      if (!current) {
        finish();
        return;
      }
      const events = diffRunState(previous, current);
      previous = current;
      for (const { event, data } of events) stream.send(event, data);
      if (events.some(({ event }) => event === 'end')) {
        finish();
        return;
      }
      schedule();
    } catch (err) {
      if (stopped) return;
      console.error(`run ${runId}: stream stopped, poll failed: ${errorText(err)}`);
      finish();
    }
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      polling = poll().finally(() => {
        polling = null;
      });
    }, pollMs);
  }

  async function stop() {
    halt();
    await polling;
    stream.close();
  }

  const entry = { stop };
  stream.onClose(halt);
  if (streams.add(entry)) schedule();
}

export function createRunsRouter({ streams, pollMs = STREAM_POLL_MS, heartbeatMs = HEARTBEAT_MS }) {
  const router = Router();

  router.get('/:runId', async (req, res) => {
    const { run, nodeRuns } = await getRun(req.params.runId);
    res.json({ run: toApi(run), nodeRuns: nodeRuns.map(toApi) });
  });

  router.get('/:runId/events', async (req, res) => {
    const { runId } = req.params;
    const state = await readRunState(runId);
    if (!state) throw new NotFoundError('run not found');

    const stream = openStream(res, { heartbeatMs });
    if (stream.isClosed()) return;
    const opening = openingEvents(state);
    for (const { event, data } of opening) stream.send(event, data);
    if (opening.at(-1).event === 'end') {
      stream.close();
      return;
    }
    followRun(runId, state, stream, { streams, pollMs });
  });

  return router;
}
