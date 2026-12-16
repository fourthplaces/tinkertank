import assert from 'node:assert/strict';
import test from 'node:test';
import { createMachineGroup } from '../index.ts';
import { createFakeClock } from '../testing.ts';
import {
  createAirailContext,
  defineAirailIo,
  type PendingHold,
} from '../../../examples/gen/airail.gen.ts';
import { airailPure } from '../../../examples/gen/airail.pure.ts';
import {
  createHubClientContext,
  defineHubClientIo,
  type ChatMessage,
  type GraphSnapshot,
} from '../../../examples/gen/hubClient.gen.ts';
import { hubPure } from '../../../examples/gen/hubClient.pure.ts';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

test('Bug #1: Late snapshot from Thread A NEVER overwrites Thread B (launch-token + auto-key fence)', async () => {
  const subs = new Map<string, { onSnapshot: (msgs: ChatMessage[]) => void; closed: boolean }>();
  const hub = createHubClientContext({
    pure: hubPure,
    io: defineHubClientIo({
      effects: {
        connect: async (_st, { ok }) => ok({ rev: 1, surfaces: [] }),
        sendMessage: async (ev, { ok }) => ok(ev.clientMsgId, 'run-1', 2),
      },
      resources: {
        transcriptStream(threadId, { emit }) {
          const entry = { onSnapshot: (msgs: ChatMessage[]) => emit.snapshot(msgs), closed: false };
          subs.set(threadId, entry);
          return () => {
            entry.closed = true;
          };
        },
        surfaceRelay() {
          return () => {};
        },
      },
    }),
  });

  hub.in.hubSelected({ url: 'http://hub-a', token: 'tA' });
  await flush();
  const s1 = hub.getSnapshot().session;
  assert.equal(s1.state, 'active');

  hub.in.threadSelected({ threadId: 'thread-A' });
  const subA = subs.get('thread-A')!;
  hub.in.threadSelected({ threadId: 'thread-B' });
  const subB = subs.get('thread-B')!;

  assert.equal(subA.closed, true, 'Thread A subscription should be cleaned up');

  subB.onSnapshot([{ id: 'mB', role: 'agent', text: 'Hello B', streaming: false }]);
  subA.onSnapshot([{ id: 'mA', role: 'agent', text: 'STALE A', streaming: false }]);

  assert.deepEqual(
    hub.views.visibleTranscript()?.map((m) => m.text),
    ['Hello B'],
    'Thread A stale snapshot must be dropped by handleId fence!',
  );
  const s2 = hub.getSnapshot().session;
  assert.equal(s2.state, 'active');
  if (s2.state === 'active') {
    assert.equal(s2.transcripts['thread-A'], undefined);
  }
  hub.dispose();
});

test('Bug #2: Switching Hubs (active -> connecting) drops Hub A transcripts/pending AND detaches airail holds', async () => {
  const group = createMachineGroup();
  const connectA = deferred<GraphSnapshot>();
  const connectB = deferred<GraphSnapshot>();
  let connectCall = 0;
  let emitHolds!: (holds: PendingHold[]) => void;

  const hub = createHubClientContext({
    group,
    pure: hubPure,
    io: defineHubClientIo({
      effects: {
        connect: async (_st, { ok }) => {
          const graph = ++connectCall === 1 ? await connectA.promise : await connectB.promise;
          return ok(graph);
        },
        sendMessage: async () => new Promise(() => {}),
      },
      resources: {
        transcriptStream: () => () => {},
        surfaceRelay: () => () => {},
      },
    }),
  });

  const airail = createAirailContext({
    group,
    pure: airailPure,
    io: defineAirailIo({
      effects: {
        refreshStatus: async (_ev, { ok }) => ok(true, ['evil.com']),
        decideHold: async (ev, { ok }) => ok(ev.holdId, []),
        unblockDomain: async (ev, { ok }) => ok(ev.host, []),
      },
      resources: {
        holdsStream(_k, { emit }) {
          emitHolds = (h) => emit.updated(h);
          return () => {};
        },
      },
    }),
  });

  hub.in.hubSelected({ url: 'http://hub-a', token: 'tA' });
  connectA.resolve({ rev: 1, surfaces: [] });
  await flush();

  assert.equal(airail.getSnapshot().guard.state, 'attached');
  emitHolds([{ id: 'hold-A', host: 'secret-a.internal', reason: 'Hub A hold' }]);
  hub.in.threadSelected({ threadId: 't1' });
  hub.in.messageSubmitted({ nodeId: 'n1', threadId: 't1', clientMsgId: 'c1', text: 'Hub A msg' });
  assert.equal(airail.views.banner()?.holds.length, 1);

  hub.in.hubSelected({ url: 'http://hub-b', token: 'tB' });
  assert.equal(airail.getSnapshot().guard.state, 'detached');
  assert.equal(airail.views.banner(), null);

  connectB.resolve({ rev: 1, surfaces: [] });
  await flush();
  const hubState = hub.getSnapshot().session;
  assert.equal(hubState.state, 'active');
  if (hubState.state === 'active') {
    assert.deepEqual(hubState.pending, {});
    assert.deepEqual(hubState.transcripts, {});
  }
  assert.equal(airail.getSnapshot().guard.state, 'attached');
  assert.deepEqual(airail.views.banner()?.holds, [], 'Hub A holds must NOT leak into Hub B!');

  hub.dispose();
  airail.dispose();
});

test('Bug #3: surfaceRelay aborted mid-open runs cleanup immediately and suppresses late ready', async () => {
  const openDeferred = deferred<{ bootstrapUrl: string }>();
  const closedIds: string[] = [];

  const hub = createHubClientContext({
    pure: hubPure,
    io: defineHubClientIo({
      effects: {
        connect: async (st, { ok }) => {
          if (st.url === 'http://hub-a') {
            return ok({
              rev: 1,
              surfaces: [{ id: 'surf-1', url: 'http://127.0.0.1:9999', path: '/', needsRelay: true }],
            });
          }
          return ok({ rev: 1, surfaces: [] });
        },
        sendMessage: async () => new Promise(() => {}),
      },
      resources: {
        transcriptStream: () => () => {},
        async surfaceRelay(surf, { emit }) {
          const info = await openDeferred.promise;
          emit.ready(info.bootstrapUrl);
          return () => {
            closedIds.push(surf.id);
          };
        },
      },
    }),
  });

  hub.in.hubSelected({ url: 'http://hub-a', token: 'tA' });
  await flush();
  hub.in.hubSelected({ url: 'http://hub-b', token: 'tB' });
  await flush();

  openDeferred.resolve({ bootstrapUrl: 'http://relay/surf-1' });
  await flush();

  assert.deepEqual(closedIds, ['surf-1'], 'Stale open must immediately invoke returned cleanup!');
  const s = hub.getSnapshot().session;
  assert.equal(s.state, 'active');
  if (s.state === 'active') {
    assert.deepEqual(s.relayUrls, {}, 'Stale ready emit must be suppressed!');
  }
  hub.dispose();
});

test('Bug #4 & #5: concurrency:latest drops stale refreshStatus, queue_by serializes decideHold, unblock fail never lies', async () => {
  const group = createMachineGroup();
  const status1 = deferred<{ enabled: boolean; domains: string[] }>();
  const status2 = deferred<{ enabled: boolean; domains: string[] }>();
  let statusCall = 0;

  const holdOrder: string[] = [];
  const hold1 = deferred<PendingHold[]>();
  const hold2 = deferred<PendingHold[]>();
  let holdCall = 0;

  const airail = createAirailContext({
    group,
    pure: airailPure,
    io: defineAirailIo({
      effects: {
        async refreshStatus(_ev, { ok }) {
          const n = ++statusCall;
          const res = n === 1 ? await status1.promise : await status2.promise;
          return ok(res.enabled, res.domains);
        },
        async decideHold(ev, { ok }) {
          const n = ++holdCall;
          holdOrder.push(`start:${n}`);
          const holds = n === 1 ? await hold1.promise : await hold2.promise;
          holdOrder.push(`end:${n}`);
          return ok(ev.holdId, holds);
        },
        async unblockDomain(ev, { fail }) {
          return fail(ev.host, 'daemon unreachable');
        },
      },
      resources: {
        holdsStream: () => () => {},
      },
    }),
  });

  group.bus.publish('hubClient/connected', { url: 'http://hub-a' });
  airail.in.refreshTriggered();

  status2.resolve({ enabled: true, domains: ['blocked.example'] });
  await flush();
  status1.resolve({ enabled: false, domains: [] });
  await flush();

  assert.equal(airail.views.banner()?.enabled, true, 'Superseded latest call must NOT overwrite newer status!');
  assert.deepEqual(airail.views.banner()?.sessionDeniedDomains, ['blocked.example']);

  airail.in.holdDecided({ holdId: 'h1', decision: { kind: 'allow_once_decision' } });
  airail.in.holdDecided({ holdId: 'h1', decision: { kind: 'deny' } });
  await flush();
  assert.deepEqual(holdOrder, ['start:1'], 'Second click must wait in queue_by holdId!');
  hold1.resolve([]);
  await flush();
  assert.deepEqual(holdOrder, ['start:1', 'end:1', 'start:2']);
  hold2.resolve([]);
  await flush();
  assert.deepEqual(holdOrder, ['start:1', 'end:1', 'start:2', 'end:2']);

  airail.in.domainUnblockClicked({ host: 'blocked.example' });
  await flush();
  assert.equal(airail.views.banner()?.error, 'daemon unreachable');
  assert.deepEqual(airail.views.banner()?.sessionDeniedDomains, ['blocked.example']);

  airail.dispose();
});

test('Bug #6: State-scoped `after 2s` retry timer auto-cancels when user switches Hubs', async () => {
  const clock = createFakeClock();
  const attemptedUrls: string[] = [];

  const hub = createHubClientContext({
    clock,
    pure: hubPure,
    io: defineHubClientIo({
      effects: {
        async connect(st, { ok, fail }) {
          attemptedUrls.push(st.url);
          if (st.url === 'http://hub-flaky') return fail('ECONNREFUSED');
          return ok({ rev: 1, surfaces: [] });
        },
        sendMessage: async () => new Promise(() => {}),
      },
      resources: {
        transcriptStream: () => () => {},
        surfaceRelay: () => () => {},
      },
    }),
  });

  hub.in.hubSelected({ url: 'http://hub-flaky', token: 't1' });
  await flush();
  assert.equal(hub.getSnapshot().session.state, 'retrying');

  clock.advance(1000);
  hub.in.hubSelected({ url: 'http://hub-good', token: 't2' });
  await flush();
  assert.equal(hub.getSnapshot().session.state, 'active');

  clock.advance(10_000);
  await flush();
  assert.deepEqual(attemptedUrls, ['http://hub-flaky', 'http://hub-good']);
  assert.equal(hub.getSnapshot().session.state, 'active');
  hub.dispose();
});
