import { defineHubClientPure } from './hubClient.gen.ts';

export const hubPure = defineHubClientPure({
  session: {
    root: {
      hubSelected(_s, ev, next) {
        return next.connecting({ url: ev.url, token: ev.token, attempt: 1 });
      },
    },
    connecting: {
      'connect.ok'(s, ev, next) {
        return next.active({ url: s.url, token: s.token, graph: ev.graph });
      },
      'connect.fail'(s, ev, next) {
        return s.attempt < 3
          ? next.retrying({ url: s.url, token: s.token, attempt: s.attempt + 1 })
          : next.disconnected({ url: s.url, reason: ev.reason });
      },
    },
    retrying: {
      'after:2s'(s, _ev, next) {
        return next.connecting({ url: s.url, token: s.token, attempt: s.attempt });
      },
    },
    active: {
      'transcriptStream.authRevoked'(s, ev, next) {
        return next.disconnected({ url: s.url, reason: ev.reason });
      },
      threadSelected(s, ev) {
        s.activeThreadId = ev.threadId;
      },
      messageSubmitted(s, ev) {
        (s.pending[ev.threadId] ??= []).push({
          id: ev.clientMsgId,
          role: 'human',
          text: ev.text,
          streaming: false,
        });
      },
      'transcriptStream.snapshot'(s, ev) {
        // Auto-attached `ev.key` guarantees snapshot writes ONLY to its own threadId!
        s.transcripts[ev.key] = ev.messages;
      },
      'transcriptStream.patch'(s, ev) {
        const list = (s.transcripts[ev.key] ??= []);
        const op = ev.op;
        if (op.kind === 'append') {
          const m = list.find((x) => x.id === op.id);
          if (m) {
            m.text += op.text;
            m.streaming = op.streaming;
          }
        }
      },
      'transcriptStream.transport'(s, ev) {
        s.transport = ev.state;
      },
      'sendMessage.ok'(s, ev) {
        for (const tid of Object.keys(s.pending)) {
          s.pending[tid] = s.pending[tid].filter((m) => m.id !== ev.clientMsgId);
        }
      },
      'sendMessage.fail'(s, ev) {
        for (const tid of Object.keys(s.pending)) {
          s.pending[tid] = s.pending[tid].filter((m) => m.id !== ev.clientMsgId);
        }
      },
      'surfaceRelay.ready'(s, ev) {
        s.relayUrls[ev.key] = ev.url;
      },
      'surfaceRelay.closed'(s, ev) {
        delete s.relayUrls[ev.key];
      },
    },
    properties: {
      'entering active starts with empty transcripts and pending maps'(before, after) {
        if (before.session.state !== 'active' && after.session.state === 'active') {
          return (
            Object.keys(after.session.transcripts).length === 0 &&
            Object.keys(after.session.pending).length === 0
          );
        }
        return true;
      },
      'thread snapshot never writes into a different thread'(before, after, ev) {
        if (
          ev.type !== 'transcriptStream.snapshot' ||
          before.session.state !== 'active' ||
          after.session.state !== 'active'
        ) {
          return true;
        }
        for (const tid of Object.keys(after.session.transcripts)) {
          if (
            tid !== ev.key &&
            JSON.stringify(after.session.transcripts[tid]) !== JSON.stringify(before.session.transcripts[tid])
          ) {
            return false;
          }
        }
        return true;
      },
    },
  },
  views: {
    visibleTranscript: ({ activeThreadId, transcripts, pending }) => {
      if (!activeThreadId) return [];
      return [...(transcripts[activeThreadId] ?? []), ...(pending[activeThreadId] ?? [])];
    },
    connectionBanner: ({ transport }) => ({ transport }),
    watchedThreads: ({ activeThreadId }) => (activeThreadId ? [activeThreadId] : []),
    neededRelays: ({ graph }) => graph.surfaces.filter((s) => s.needsRelay),
  },
});
