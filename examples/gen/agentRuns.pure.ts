import { defineAgentRunsPure } from './agentRuns.gen.ts';

export const agentRunsPure = defineAgentRunsPure({
  worker: {
    ready: {
      workerDropped(_s, ev, next) {
        return next.backoff({ attempt: 1, lastReason: ev.reason });
      },
    },
    backoff: {
      'after:retryDelayMs'(_s, _ev, next) {
        return next.ready();
      },
      workerDropped(s, ev, next) {
        return next.backoff({ attempt: s.attempt + 1, lastReason: ev.reason });
      },
    },
    timers: {
      retryDelayMs(s) {
        return 1000 * Math.pow(2, s.attempt - 1);
      },
    },
    hooks: {
      markReady(_s, data) {
        data.hookLog.push('entered:ready');
      },
    },
  },
  threadRun: {
    idle: {
      runRequested(_s, ev, next) {
        return next.running({ runId: `run-${ev.threadId}` });
      },
    },
    running: {
      runCancelled(_s, _ev, next) {
        return next.idle();
      },
      'hubClient/left'(_s, _ev, next) {
        return next.idle();
      },
      'streamRun.ok'(_s, _ev, next) {
        return next.idle();
      },
      'streamRun.fail'(_s, ev, next) {
        return next.failed({ reason: ev.reason });
      },
    },
    'running.streaming': {
      'streamRun.delta'(s, ev) {
        s.tokens += ev.chunk;
      },
      'streamRun.approvalNeeded'(_s, ev, next) {
        return next.waitingApproval({ ticketId: ev.ticketId });
      },
    },
    'running.waitingApproval': {
      approvalResolved(_s, ev, next) {
        return ev.approved ? next.streaming() : next.idle();
      },
    },
    failed: {
      runRequested(_s, ev, next) {
        return next.running({ runId: `retry-${ev.threadId}` });
      },
      'hubClient/left'(_s, _ev, next) {
        return next.idle();
      },
    },
  },
  views: {
    activeRunCount(runs) {
      let n = 0;
      for (const st of Object.values(runs)) {
        if (st.state === 'running.streaming' || st.state === 'running.waitingApproval') n++;
      }
      return n;
    },
  },
});
