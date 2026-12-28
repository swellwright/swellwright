-- The indexes of the reads of an M4a run (ADR 0057, delivery PR 5a). The view of a run reads the run's observations in
-- the order of their events (the newest 50, those its records rest on, and the look a partial rollback stands on) and
-- the latest rollback requested for an apply run, by the order of the audit entries of the requests; without these,
-- both reads scan their whole table. Two plain b-tree indexes and nothing else: no table, column, key, CHECK, trigger or
-- grant changes, no row is written, and the runtime login keeps exactly its rights (an index has no privileges of its
-- own). The migration coordinator refuses, before the deploy, a schema in which a relation already has either name.

-- CreateIndex
CREATE INDEX "m4a_observations_run_event_idx" ON "m4a_observations"("run_id", "event_seq");

-- CreateIndex
CREATE INDEX "m4a_requests_rollback_of_run_idx" ON "m4a_requests"("rollback_of_run_id", "audit_seq");
