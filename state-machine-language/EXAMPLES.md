# `.machine` v0 Golden Examples (Parser-Clean)

> Every line below conforms strictly to the closed EBNF and static rules in [`GRAMMAR.md`](./GRAMMAR.md). All 5 bugs caught during the blind Claude + Codex red-team are fixed here:
> 1. Initial states require zero unsupplied parameters.
> 2. `hubClient` emits `pub fact left` on `active` `on_exit` so `airail` always resets when switching Hubs (`active -> connecting`).
> 3. `airail` stores Hub-scoped `holds` inside `attached(...)` so leaving `attached` drops them automatically.
> 4. `transcriptStream` carries its auto-attached `key` (`threadId`) and launch-token fence—Thread A can never overwrite Thread B.
> 5. `property` predicates are non-vacuous and actually inspect state transitions (no tautologies).

---

## 1. Workspace (`workspace.machine`)

```text
workspace mothership_fe {
  layers [base, domain, door]

  not_there_yet {
    allow_once "hubClient" -> reaches "net" reason "legacy direct fetch until host port migration"
  }
}
```

---

## 2. Mothership Client: `hubClient` (`contexts/hub/`)

### `hub.machine`
```text
context hubClient (layer: domain, reaches: [net, host]) {
  struct ChatMessage   { id: string, role: string, text: string, streaming: bool }
  struct SurfaceInfo   { id: string, url: string, path: string, needsRelay: bool }
  struct GraphSnapshot { rev: u64, surfaces: SurfaceInfo[] }
  struct SavedHub      { id: string, url: string, name: string }
  struct BannerView    { transport: "live" | "reconnecting" }

  enum TranscriptOp {
    append(id: string, at: u64, text: string, streaming: bool),
    upsert(msg: ChatMessage),
    remove(id: string),
  }

  enum SendError {
    unauthorized,
    requires_approval(ticketId: string),
    signed_out(provider: string),
    unconfirmed,
  }

  in hubSelected(url: string, token: string)
  in messageSubmitted(nodeId: string, threadId: string, clientMsgId: string, text: string)
  in threadSelected(threadId: string?)

  pub fact connected(url: string)
  pub fact left

  machine session {
    data {
      savedHubs: SavedHub[] = []
    }

    // Root transition: applies from ANY state; exits current state (firing `on_exit`!) and aborts its scope
    on hubSelected -> connecting

    states initial disconnected {
      disconnected(url: string = "", reason: string? = null)

      connecting(url: string, token: string, attempt: u64 = 1) {
        on connect.ok   -> active
        on connect.fail -> retrying | disconnected
      }

      retrying(url: string, token: string, attempt: u64) {
        after 2s -> connecting
      }

      // Leaving `active` (via `hubSelected` OR `authRevoked`) fires `on_exit emit pub left`,
      // drops ALL fields below, and revokes every scoped effect & resource launch token!
      active(
        url: string,
        token: string,
        graph: GraphSnapshot,
        transport: "live" | "reconnecting" = "live",
        activeThreadId: string? = null,
        transcripts: Map<string, ChatMessage[]> = {},
        pending: Map<string, ChatMessage[]> = {},
        relayUrls: Map<string, string> = {},
      ) {
        on_enter emit pub connected(url)
        on_exit  emit pub left

        on transcriptStream.authRevoked -> disconnected

        on threadSelected
        on messageSubmitted | sendMessage.ok | sendMessage.fail
        on transcriptStream.snapshot | transcriptStream.patch | transcriptStream.transport
        on surfaceRelay.ready | surfaceRelay.closed
      }
    }

    property "entering active starts with empty transcripts and pending maps"
    property "thread snapshot never writes into a different thread"
  }

  pub view visibleTranscript: ChatMessage[] reads session.active.{ activeThreadId, transcripts, pending }
  pub view connectionBanner: BannerView     reads session.active.{ transport }
  view watchedThreads: string[]             reads session.active.{ activeThreadId }
  view neededRelays: SurfaceInfo[]          reads session.active.{ graph }

  effect connect (in: connecting, concurrency: latest, uses: [net]) {
    on   enter connecting
    ok   (graph: GraphSnapshot)
    fail (reason: string)
  }

  effect sendMessage (in: active, concurrency: queue_by threadId, uses: [net]) {
    on   messageSubmitted
    ok   (clientMsgId: string, runId: string, rev: u64)
    fail (clientMsgId: string, reason: SendError)
  }

  // `each: view.watchedThreads` returns `string[]`; runtime auto-attaches `ev.key` (threadId) to every emit!
  resource transcriptStream (in: active, each: view.watchedThreads, uses: [net]) {
    emits snapshot(messages: ChatMessage[])
        | patch(op: TranscriptOp)
        | transport(state: "live" | "reconnecting")
        | authRevoked(reason: string)
  }

  // `SurfaceInfo` has `id: string` -> reconciler keys handles strictly by `surf.id`!
  resource surfaceRelay (in: active, each: view.neededRelays, uses: [host]) {
    emits ready(url: string) | closed
  }
}
```

### `hub.pure.ts` *(pure, narrowed, zero I/O)*
```ts
import { defineHubClientPure } from './hub.gen';

export default defineHubClientPure({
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
      // `ev.key` is auto-attached by the resource reconciler (guaranteed to be the stream's threadId!)
      s.transcripts[ev.key] = ev.messages;
    },
    'transcriptStream.patch'(s, ev) {
      const list = (s.transcripts[ev.key] ??= []);
      if (ev.op.kind === 'append') {
        const msg = list.find((m) => m.id === ev.op.id);
        if (msg) {
          msg.text += ev.op.text;
          msg.streaming = ev.op.streaming;
        }
      } else if (ev.op.kind === 'upsert') {
        const idx = list.findIndex((m) => m.id === ev.op.msg.id);
        if (idx >= 0) list[idx] = ev.op.msg;
        else list.push(ev.op.msg);
      } else {
        s.transcripts[ev.key] = list.filter((m) => m.id !== ev.op.id);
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
  views: {
    visibleTranscript: ({ activeThreadId, transcripts, pending }) => {
      if (!activeThreadId) return [];
      const confirmed = transcripts[activeThreadId] ?? [];
      const confirmedIds = new Set(confirmed.map((m) => m.id));
      const inflight = (pending[activeThreadId] ?? []).filter((m) => !confirmedIds.has(m.id));
      return [...confirmed, ...inflight];
    },
    connectionBanner: ({ transport }) => ({ transport }),
    watchedThreads: ({ activeThreadId }) => (activeThreadId ? [activeThreadId] : []),
    neededRelays: ({ graph }) => graph.surfaces.filter((s) => s.needsRelay),
  },
  properties: {
    // Non-vacuous: triggers on EVERY transition into `active` (checked by vacuity gate in `machine verify`)
    'entering active starts with empty transcripts and pending maps'(before, after) {
      if (before.session.state !== 'active' && after.session.state === 'active') {
        return Object.keys(after.session.transcripts).length === 0
          && Object.keys(after.session.pending).length === 0;
      }
      return true;
    },
    'thread snapshot never writes into a different thread'(before, after, ev) {
      if (ev.type !== 'transcriptStream.snapshot' || before.session.state !== 'active' || after.session.state !== 'active') {
        return true;
      }
      for (const tid of Object.keys(after.session.transcripts)) {
        if (tid !== ev.key && after.session.transcripts[tid] !== before.session.transcripts[tid]) {
          return false;
        }
      }
      return true;
    },
  },
});
```

### `hub.io.ts` *(launch-fenced effects & keyed resources with return-cleanup)*
```ts
import { defineHubClientIo } from './hub.gen';

export default defineHubClientIo({
  effects: {
    async connect(state, { net, signal, ok, fail }) {
      try {
        const graph = await net.fetchGraph(state.url, state.token, { signal });
        return ok(graph);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
    async sendMessage(ev, { net, signal, ok, fail }) {
      const res = await net.sendMessage(ev, { signal });
      return res.kind === 'ok'
        ? ok(ev.clientMsgId, res.runId, res.rev)
        : fail(ev.clientMsgId, res.kind === 'rejected' ? res.reason : 'unconfirmed');
    },
  },
  resources: {
    async surfaceRelay(surf, { host, emit }) {
      const info = await host.openSurfaceRelay(surf.id, surf.url, surf.path);
      emit.ready(info.bootstrapUrl);
      return () => {
        void host.closeSurfaceRelay(surf.id);
      };
    },
    transcriptStream(threadId, { net, emit }) {
      return net.subscribeTranscript(threadId, {
        onSnapshot: (msgs) => emit.snapshot(msgs),
        onPatch: (op) => emit.patch(op),
        onTransport: (t) => emit.transport(t),
        onAuthRevoked: (r) => emit.authRevoked(r),
      });
    },
  },
});
```

---

## 3. Mothership Client: `airail` (`contexts/airail/airail.machine`)

Fixed from red-team Finding #5: `holds` live inside `attached(...)` (not global `data`), and `hubClient/left` fires on **every** exit from `hubClient.session.active` (including `active -> connecting` on Hub switch!)—so `airail` always detaches and drops Hub A's holds cleanly:

```text
context airail (layer: domain, allow: [hubClient], reaches: [host]) {
  struct PendingHold { id: string, host: string, reason: string }
  struct BannerView  { enabled: bool, holds: PendingHold[], sessionDeniedDomains: string[], busyHoldIds: string[], unblockingHosts: string[], error: string? }
  enum HoldDecision  { allow_once_decision, allow_session, deny }

  in holdDecided(holdId: string, decision: HoldDecision)
  in domainUnblockClicked(host: string)
  in refreshTriggered

  machine guard {
    states initial detached {
      detached {
        on hubClient/connected -> attached
      }

      // Leaving `attached` (on Hub switch OR disconnect!) drops holds & aborts all in-flight decisions
      attached(
        enabled: bool = false,
        holds: PendingHold[] = [],
        sessionDeniedDomains: string[] = [],
        busyHoldIds: string[] = [],
        unblockingHosts: string[] = [],
        error: string? = null,
      ) {
        on hubClient/left -> detached

        on holdsStream.updated
        on refreshStatus.ok | refreshStatus.fail
        on holdDecided | decideHold.ok | decideHold.fail
        on domainUnblockClicked | unblockDomain.ok | unblockDomain.fail
      }
    }

    property "failed unblock never removes the host from sessionDeniedDomains"
    property "decideHold ok or fail always clears holdId from busyHoldIds"
  }

  pub view banner: BannerView reads guard.attached.{ enabled, holds, sessionDeniedDomains, busyHoldIds, unblockingHosts, error }

  effect refreshStatus (in: attached, concurrency: latest, uses: [host]) {
    on   enter attached | holdsStream.updated | refreshTriggered | decideHold.ok
    ok   (enabled: bool, sessionDeniedDomains: string[])
    fail (message: string)
  }

  effect decideHold (in: attached, concurrency: queue_by holdId, uses: [host]) {
    on   holdDecided
    ok   (holdId: string, holds: PendingHold[])
    fail (holdId: string, holds: PendingHold[], message: string?)
  }

  effect unblockDomain (in: attached, concurrency: leading_by host, uses: [host]) {
    on   domainUnblockClicked
    ok   (host: string, sessionDeniedDomains: string[])
    fail (host: string, message: string)
  }

  resource holdsStream (in: attached, uses: [host]) {
    emits updated(holds: PendingHold[])
  }
}
```

---

## 4. Dotwork: 60fps `ephemeral` Tool (`contexts/canvasTool/canvasTool.machine`)

```text
context canvasTool (layer: domain) {
  struct Point { x: f64, y: f64 }
  struct Box   { x: f64, y: f64, w: f64, h: f64 }

  in dragStarted(id: string, startBox: Box)
  in dragMoved(dx: f64, dy: f64)
  in dragEnded
  in panStarted(start: Point)
  in panEnded
  in gestureCancelled

  pub fact elementMoved(id: string, dx: f64, dy: f64)

  ephemeral machine tool {
    states initial idle {
      idle {
        on dragStarted -> dragging
        on panStarted  -> panning
      }
      dragging(id: string, startBox: Box, dx: f64 = 0.0, dy: f64 = 0.0) {
        on dragMoved
        on dragEnded        -> idle emit pub elementMoved(id, dx, dy)
        on gestureCancelled -> idle
      }
      panning(start: Point) {
        on panEnded         -> idle
        on gestureCancelled -> idle
      }
    }
  }
}
```

---

## 5. UI Kit: Zero-Hidden-State `dropdown` (`contexts/dropdown/`)

Reusable UI widgets (dropdowns, comboboxes, tooltips, modal stacks) follow the exact same `.machine` pattern — zero `useState`, zero `useEffect`, zero hidden `setTimeout`, and full snapshot inspectability + chaos-fuzzing.

### `dropdown.machine`
```text
context dropdown (layer: base) {
  struct DropdownView { open: bool, highlighted: i64, query: string }

  in triggerClicked(itemCount: u64)
  in arrowMoved(delta: i64)
  in charTyped(ch: string)
  in itemPicked(index: u64)
  in dismissed

  pub fact picked(index: u64)

  ephemeral machine menu {
    states initial closed {
      closed {
        on triggerClicked -> open
      }

      open(itemCount: u64, highlighted: u64 = 0) {
        initial browsing
        on triggerClicked -> closed
        on dismissed      -> closed
        on arrowMoved
        on itemPicked     -> closed emit pub picked(index)

        browsing {
          on charTyped -> typing
        }

        typing(query: string) {
          after 500ms  -> browsing
          on charTyped -> typing
        }
      }
    }

    property "dismissed always closes the dropdown"
    property "highlighted index always stays within itemCount when open"
  }

  pub view ui: DropdownView reads menu
}
```

### `dropdown.pure.ts` (zero React, zero DOM, auto-compiled simple edges)
```ts
import { defineDropdownPure } from './dropdown.gen';

export const dropdownPure = defineDropdownPure({
  closed: {
    triggerClicked: (_s, ev, next) => next.open({ itemCount: ev.itemCount }),
  },
  open: {
    arrowMoved: (s, ev) => {
      if (s.itemCount === 0) {
        s.highlighted = 0;
        return;
      }
      const raw = (s.highlighted + ev.delta) % s.itemCount;
      s.highlighted = raw < 0 ? raw + s.itemCount : raw;
    },
  },
  'open.browsing': {
    charTyped: (_s, ev, next) => next.typing({ query: ev.ch }),
  },
  'open.typing': {
    charTyped: (s, ev, next) => next.typing({ query: s.query + ev.ch }),
  },
  views: {
    ui: (menu) => ({
      open: menu.state !== 'closed',
      highlighted: menu.state === 'closed' ? -1 : menu.highlighted,
      query: menu.state === 'open.typing' ? menu.query : '',
    }),
  },
  properties: {
    'dismissed always closes the dropdown': (_b, after, ev) =>
      ev.type !== 'dismissed' || after.menu.state === 'closed',
    'highlighted index always stays within itemCount when open': (_b, after) =>
      after.menu.state === 'closed' ||
      after.menu.itemCount === 0 ||
      after.menu.highlighted < after.menu.itemCount,
  },
});
```

### Pure React / Paperclip View (zero `useState`, zero `useEffect`, zero `setTimeout`)
```tsx
export function EngineDropdown({ items }: Props) {
  const ui = useSyncExternalStore(engineMenu.subscribe, engineMenu.views.ui);

  return (
    <div>
      <button onClick={() => engineMenu.in.triggerClicked({ itemCount: items.length })}>
        Select Engine
      </button>

      {ui.open && (
        <ul
          role="listbox"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') engineMenu.in.arrowMoved({ delta: 1 });
            else if (e.key === 'ArrowUp') engineMenu.in.arrowMoved({ delta: -1 });
            else if (e.key === 'Escape') engineMenu.in.dismissed();
            else if (e.key === 'Enter' && ui.highlighted >= 0) {
              engineMenu.in.itemPicked({ index: ui.highlighted });
            } else if (e.key.length === 1) {
              engineMenu.in.charTyped({ ch: e.key });
            }
          }}
        >
          {items.map((item, i) => (
            <li
              key={item.id}
              data-highlighted={i === ui.highlighted}
              onClick={() => engineMenu.in.itemPicked({ index: i })}
            >
              {item.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
```
