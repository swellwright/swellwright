import { MemoryM4aStore } from '@swellwright/engine';

import { runM4aStepStoreScenarios } from '../testing/m4a-store-scenarios.js';

runM4aStepStoreScenarios('memory', (clock) => {
  const store = new MemoryM4aStore({ clock });
  return Promise.resolve({
    store,
    createRun: async (runId, binding) => {
      await store.registerRun(runId, binding);
    },
    setRun: (runId, change) => store.setRun(runId, change),
  });
});
