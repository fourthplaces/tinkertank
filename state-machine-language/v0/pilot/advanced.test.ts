import assert from 'node:assert/strict';
import test from 'node:test';
import { createContextBus, createFakeClock } from '../runtime/index.ts';
import { createAgentRunsContext, defineAgentRunsIo } from './gen/agentRuns.gen.ts';
import { agentRunsPure } from './gen/agentRuns.pure.ts';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

test('Gaps #1-#4: Nested HSM LCA + Keyed Multi-Instance + Orthogonal Regions + Dynamic Exponential Backoff', async () => {
  const bus = createContextBus();
  const clock = createFakeClock();

  const runs = new Map<
    string,
    {
      aborted: boolean;
      emitDelta: (chunk: string) => void;
      emitApproval: (ticketId: string) => void;
      finishOk: () => void;
      finishFail: (reason: string) => void;
    }
  >();

  const ctx = createAgentRunsContext({
    bus,
    clock,
    pure: agentRunsPure,
    io: defineAgentRunsIo({
      effects: {
        streamRun(input, { signal, ok, fail, emit }) {
          const done = deferred<'ok' | { fail: string }>();
          const entry = {
            aborted: false,
            emitDelta: (c: string) => emit.delta(c),
            emitApproval: (t: string) => emit.approvalNeeded(t),
            finishOk: () => done.resolve('ok'),
            finishFail: (r: string) => done.resolve({ fail: r }),
          };
          signal.addEventListener('abort', () => {
            entry.aborted = true;
          });
          runs.set(input.threadId, entry);
          return done.promise.then((r) => (r === 'ok' ? ok() : fail(r.fail)));
        },
      },
    }),
  });

  // Gap #1 pure on_enter hook ran on initial bootstrap!
  assert.deepEqual(ctx.getState().workerData.hookLog, ['entered:ready']);

  // Gap #4: Dynamic exponential backoff (attempt 1 -> 1s, attempt 2 -> 2s)
  ctx.in.workerDropped({ reason: 'tcp reset' });
  assert.equal(ctx.getState().worker.state, 'backoff');
  clock.advance(999);
  assert.equal(ctx.getState().worker.state, 'backoff');
  // Second drop while in backoff bumps attempt -> 2 (external self-transition cancels old 1s timer, schedules 2s!)
  ctx.in.workerDropped({ reason: 'still down' });
  clock.advance(1000);
  assert.equal(ctx.getState().worker.state, 'backoff', 'attempt 2 must wait full 2000ms!');
  clock.advance(1000);
  assert.equal(ctx.getState().worker.state, 'ready');
  assert.deepEqual(ctx.getState().workerData.hookLog, ['entered:ready', 'entered:ready']);

  // Gap #2 + #3: Two concurrent keyed thread runs operating orthogonally to `worker`!
  ctx.in.runRequested({ threadId: 't-A', prompt: 'hello A' });
  ctx.in.runRequested({ threadId: 't-B', prompt: 'hello B' });
  assert.equal(ctx.views.activeRunCount(), 2);

  const runA = runs.get('t-A')!;
  const runB = runs.get('t-B')!;

  // Stream tokens into BOTH independently
  runA.emitDelta('Alpha ');
  runB.emitDelta('Beta ');

  // Gap #1 (LCA): t-A moves `running.streaming -> running.waitingApproval`
  // `running` stays alive: `streamRun` MUST NOT abort, and `runId` + `tokens` MUST be preserved!
  runA.emitApproval('ticket-42');
  assert.equal(runA.aborted, false, 'LCA sibling transition inside running MUST NOT abort streamRun!');
  const sA1 = ctx.getState().threadRun['t-A'];
  assert.equal(sA1.state, 'running.waitingApproval');
  if (sA1.state === 'running.waitingApproval') {
    assert.equal(sA1.runId, 'run-t-A');
    assert.equal(sA1.tokens, 'Alpha ');
    assert.equal(sA1.ticketId, 'ticket-42');
  }

  // Approve t-A -> returns to `running.streaming`, still same `streamRun` effect alive!
  ctx.in.approvalResolved({ threadId: 't-A', approved: true });
  assert.equal(runA.aborted, false);
  runA.emitDelta('Done!');
  const sA2 = ctx.getState().threadRun['t-A'];
  assert.equal(sA2.state, 'running.streaming');
  if (sA2.state === 'running.streaming') {
    assert.equal(sA2.tokens, 'Alpha Done!');
  }

  // Cancel ONLY t-A -> aborts ONLY t-A's streamRun; t-B stays alive and streaming!
  ctx.in.runCancelled({ threadId: 't-A' });
  assert.equal(runA.aborted, true);
  assert.equal(runB.aborted, false);
  assert.equal(ctx.getState().threadRun['t-A'].state, 'idle');
  assert.equal(ctx.getState().threadRun['t-B'].state, 'running.streaming');
  assert.equal(ctx.views.activeRunCount(), 1);

  // Unkeyed cross-context broadcast `hubClient/left` aborts ALL remaining live thread runs!
  bus.publish('hubClient/left', {});
  await flush();
  assert.equal(runB.aborted, true, 'hubClient/left broadcast must abort remaining thread runs!');
  assert.equal(ctx.getState().threadRun['t-B'].state, 'idle');
  assert.equal(ctx.views.activeRunCount(), 0);

  ctx.dispose();
});
