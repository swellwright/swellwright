// @swellwright/policy: the rules that decide whether an action may go on. Pure functions, no I/O.
//
// What is here: the admission policy of the one M4a action (ADR 0057; P-001, P-002 and P-016 of ADR 0054 as ADR 0057
// maps them, and its window), and the deadline arithmetic of the first enrollment's one send (ADR 0058, ADR 0061). The
// general policy model of the design is not built.

export {
  ENROLLMENT_APPROVAL_MAX_AGE_MS,
  checkEnrollmentDispatchTime,
  checkEnrollmentHostWrite,
  computeEnrollmentDeadline,
  enrollmentDeadlineInputOf,
  enrollmentUptimeMs,
  toEnrollmentDeadline,
  type EnrollmentClockReading,
  type EnrollmentDeadlineFacts,
  type EnrollmentDeadlineInput,
  type EnrollmentDeadlineLimits,
  type EnrollmentDeadlineResult,
  type EnrollmentDispatchTimeInput,
  type EnrollmentDispatchTimeResult,
  type EnrollmentHostWriteInput,
  type EnrollmentHostWriteResult,
} from './enrollment-deadline.js';

export {
  M4A_POLICY_CHECKS,
  M4A_POLICY_RULES,
  M4A_POLICY_STAGES,
  M4A_POLICY_VERDICTS,
  M4A_POLICY_VERSION,
  evaluateM4aAdmission,
  m4aApprovalDeadline,
  m4aInstantMs,
  type M4aAdmissionInput,
  type M4aAdmissionStageInput,
  type M4aApprovalFact,
  type M4aDispatchStageInput,
  type M4aGuardFact,
  type M4aLabMember,
  type M4aLabSetFact,
  type M4aPlanStageInput,
  type M4aPolicyCheck,
  type M4aPolicyDecision,
  type M4aPolicyError,
  type M4aPolicyFinding,
  type M4aPolicyRule,
  type M4aPolicyStage,
  type M4aPolicyVerdict,
  type M4aRevisionFacts,
  type M4aSlotFact,
  type M4aTimeFact,
} from './m4a-admission.js';
