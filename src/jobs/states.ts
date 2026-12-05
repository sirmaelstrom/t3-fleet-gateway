/** Job states as stored in `jobs.state`. */
export const JOB_STATES = [
  'queued',
  'dispatching',
  'running',
  'needs_input',
  'idle',
  'cancel_requested',
  'cancelled',
  'failed',
  'unknown',
  'released',
] as const;
export type JobState = (typeof JOB_STATES)[number];

/**
 * States that occupy one of a host's `maxConcurrentJobs` slots, for jobs the gateway launched.
 * `unknown` counts: a launch may have happened. Standing jobs never hold a slot.
 */
export const RUNNING_STATES: readonly JobState[] = ['dispatching', 'running', 'needs_input', 'cancel_requested', 'unknown'];

/** No further transitions happen from these states. */
export const TERMINAL_STATES: readonly JobState[] = ['cancelled', 'failed', 'released'];

/** Every state that is not terminal. */
export const OPEN_STATES: readonly JobState[] = JOB_STATES.filter((state) => !TERMINAL_STATES.includes(state));

export function isTerminal(state: JobState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** What each state means to an agent. Shown by work_status and in tool descriptions. */
export const STATE_MEANINGS: Record<JobState, string> = {
  queued: 'Waiting for a free slot on its host; the T3 thread does not exist yet.',
  dispatching: 'The gateway is creating the T3 thread and worktree right now.',
  running: 'The worker is working on its turn.',
  needs_input:
    'The worker is blocked: it asked a question (answer with work_respond) or needs a permission approval that only the operator can give in T3 (projects with runtimeMode approval-required).',
  idle:
    "Nothing is running on the thread: the worker's turn is over. A failed turn stays idle with lastError t3_run_failed; use work_continue to retry. " +
    'Read its latest reply (work_status); idle is not proof the task succeeded. ' +
    'A worker that delegated work to other threads (a coordinator usually does) goes idle while that work runs and starts its next turn ' +
    'by itself when it is done. waitingOnDelegatedWork tells which, and wins over the reply text when they disagree: while it is true, ' +
    'do not send new instructions; wait for its next turn in work_feed. When it is false, send the next instruction with work_continue ' +
    'when the reply asks for input or the work is done; if work_feed reports delegated_work_ended (its delegated work ended but it ' +
    'did not resume), send work_continue asking it to check on that work.',
  cancel_requested: 'An interrupt was requested; waiting for T3 to confirm the thread stopped.',
  cancelled: 'Stopped by work_cancel. Terminal.',
  released:
    'A standing job the operator stopped tracking (t3-fleet-gateway jobs release). The T3 thread itself was not touched. Terminal.',
  failed: 'The job could not start or its thread is missing. Terminal; see lastError. Worker turn failures are idle and can be continued.',
  unknown:
    'The gateway cannot tell yet whether the launch happened (for example the response was lost). It is checking T3; do not start a duplicate yet.',
};
