import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';

import { getM4aRun, listM4aRunEvents } from '../api.js';
import { RunWatch, type RunWatchSnapshot } from './run-watch.js';

/** How often an open run is read again; a poll that failed is followed by a longer wait. */
const POLL_MS = 5000;
const POLL_AFTER_FAILURE_MS = 15000;

const WAITING: RunWatchSnapshot = {
  runId: null,
  status: 'loading',
  run: null,
  events: [],
  cursor: 0,
  stale: false,
  failure: null,
  busy: true,
};

/**
 * Watches one run by polling (`RunWatch`): it reads nothing while `runId` is null, starts again from nothing when the
 * run changes, pauses while the tab is hidden and stops polling a run the person may not read or that is not there
 * (the refresh button still asks once more).
 */
export function useRunWatch(runId: string | null): {
  snapshot: RunWatchSnapshot;
  refresh: () => void;
} {
  const [watch] = useState(
    () => new RunWatch({ readRun: getM4aRun, readEvents: listM4aRunEvents }),
  );
  const current = useSyncExternalStore(watch.subscribe, watch.getSnapshot, watch.getSnapshot);
  // The cache of the signed-in session: the console makes a new one for every session, so what was read for one
  // session is never shown to the next, even when the same account signs in again.
  const session = useQueryClient();

  useEffect(() => {
    watch.open(runId, session);
    return () => {
      watch.open(null);
    };
  }, [watch, runId, session]);

  const pollable =
    runId !== null &&
    current.status !== 'unauthorized' &&
    current.status !== 'forbidden' &&
    current.status !== 'not_found';
  const slow = current.failure !== null;
  useEffect(() => {
    if (!pollable) {
      return undefined;
    }
    const timer = window.setInterval(
      () => {
        if (!document.hidden) {
          void watch.refresh();
        }
      },
      slow ? POLL_AFTER_FAILURE_MS : POLL_MS,
    );
    return () => {
      window.clearInterval(timer);
    };
  }, [watch, pollable, slow]);

  // For the first render of a run, before the effect has opened it: the run is loading, not absent.
  const snapshot = runId !== null && current.runId !== runId ? WAITING : current;
  return {
    snapshot,
    refresh: () => {
      void watch.refresh();
    },
  };
}
