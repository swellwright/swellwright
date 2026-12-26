# packages/policy

Policy rules and evaluation.

Today it holds one pure function, `evaluateM4aAdmission` (ADR 0057, ADR 0054 "Action admission"): the admission
decision for the M4a lab action, with no I/O and no clock of its own. Given the binding, the approval, the time and its
uncertainty, the current revisions, the lab set and the slot, it returns every check that refused, the stale reasons
and the closed error of the contract. It is used by the steps before a send and by the emulated receiver at admission.
Nothing else of the policy engine is built.
