import { expect, it } from "vite-plus/test";

type Cache = "closed" | "current" | "stale" | "tombstone" | "deleted";

type Worker = {
  live: boolean;
  cache: Cache;
  primaryLock: boolean;
  otherLock: boolean;
  requested: boolean;
};

type State = {
  workers: Worker[];
  queue: number[];
  web: number;
  handles: number;
  ready: boolean;
  inbox: number;
  branchExists: boolean;
};

type Edge = {
  label: string;
  worker: number;
  next: State;
  io?: "acquire" | "open" | "pager" | "metadata";
};

const none = -1;

const handoff = new Set([
  "grant Web Lock",
  "clean up exited handles",
  "retry",
  "receive",
  "defer yield",
  "unlock",
  "drain one lock",
]);

const idle: Worker = {
  live: true,
  cache: "closed",
  primaryLock: false,
  otherLock: false,
  requested: false,
};

// Mirror spec/cow-lease.qnt. A head update makes cached maps stale. A deletion
// leaves a tombstone until refresh even if the branch name is recreated first.
// The two lock bits distinguish the modeled branch from a second local pager.
it.each([2, 3])("exhaustively checks lease safety and progress with %i workers", (count) => {
  const start = performance.now();

  const initial: State = {
    workers: Array.from({ length: count }, () => idle),
    queue: [],
    web: none,
    handles: none,
    ready: false,
    inbox: 0,
    branchExists: true,
  };

  const states = [initial];
  const indexes = new Map([[key(initial), 0]]);
  const incoming: number[][] = [[]];
  const parent = [{ from: -1, label: "init" }];
  const covered = new Set<string>();
  let edgeCount = 0;

  function fail(at: number, reason: string): never {
    const trace = [];

    for (let i = at; i >= 0; i = parent[i]!.from) trace.push(parent[i]!.label);

    throw new Error(
      reason + "\n" + trace.reverse().join(" -> ") + "\n" + JSON.stringify(states[at]),
    );
  }

  for (let from = 0; from < states.length; from++) {
    const state = states[from]!;

    if (
      state.ready &&
      (state.web === none || state.web !== state.handles || !state.workers[state.web]!.live)
    ) {
      fail(from, "Ready worker lacks exclusive OPFS handles and the Web Lock");
    }

    if (
      state.handles !== none &&
      state.workers[state.handles]!.live &&
      state.handles !== state.web
    ) {
      fail(from, "Live handle owner lacks the Web Lock");
    }

    for (const [id, worker] of state.workers.entries()) {
      if ((worker.primaryLock || worker.otherLock) && !ready(state, id)) {
        fail(from, "SQLite locks survived the worker's lease");
      }

      if (ready(state, id) && (worker.cache === "stale" || worker.cache === "tombstone")) {
        fail(from, "Lease exposed a stale pager before replaying peer updates");
      }
    }

    const edges = successors(state);

    if (
      !edges.some(({ label }) => label !== "exit") &&
      state.workers.some((worker) => worker.live)
    ) {
      fail(from, "Live workers have no enabled action");
    }

    for (const { label, worker, next, io } of edges) {
      covered.add(label);
      edgeCount++;

      if (io === "acquire" && (state.web !== worker || state.handles !== none)) {
        fail(from, "Tried to open OPFS handles outside the Web Lock or before cleanup");
      }

      if (io && io !== "acquire" && (!ready(state, worker) || state.handles !== worker)) {
        fail(from, label + " did not hold a lease");
      }

      if (io === "pager" && (!state.branchExists || state.workers[worker]!.cache !== "current")) {
        fail(from, label + " used a stale or deleted pager");
      }

      const nextKey = key(next);
      let to = indexes.get(nextKey);

      if (to === undefined) {
        to = states.length;
        indexes.set(nextKey, to);
        states.push(next);
        incoming.push([]);
        parent.push({ from, label: label + " " + worker });
      }

      if (to !== from && (io === "acquire" || handoff.has(label))) incoming[to]!.push(from);
    }
  }

  let waitingChecks = 0;

  // Reverse BFS uses only handoff actions, including unlock and retries.
  // No new SQLite operation, lease request, or worker exit can rescue a waiter.
  for (let id = 0; id < count; id++) {
    const reachable = new Uint8Array(states.length);
    const queue = [];

    for (const [index, state] of states.entries()) {
      if (ready(state, id)) {
        reachable[index] = 1;
        queue.push(index);
      }
    }

    for (let i = 0; i < queue.length; i++) {
      for (const predecessor of incoming[queue[i]!]!) {
        if (!reachable[predecessor]) {
          reachable[predecessor] = 1;
          queue.push(predecessor);
        }
      }
    }

    for (const [index, state] of states.entries()) {
      if (!state.queue.includes(id) && !(state.web === id && !state.ready)) continue;

      if (!reachable[index]) {
        fail(index, "Worker " + id + " cannot acquire the lease cooperatively");
      }

      waitingChecks++;
    }
  }

  expect([...covered]).toEqual(
    expect.arrayContaining([
      "drop",
      "retry",
      "defer yield",
      "drain one lock",
      "header then yield",
      "wait for cleanup",
      "refresh stale head",
      "detect recreated branch",
      "reject deleted pager",
    ]),
  );
  console.info(
    `${count} workers: ${states.length} states, ${edgeCount} transitions, ${waitingChecks} waiting checks in ${Math.round(performance.now() - start)} ms`,
  );
});

function successors(state: State): Edge[] {
  const edges: Edge[] = [];

  const add = (label: string, worker: number, next: State, io?: Edge["io"]) => {
    edges.push({ label, worker, next, io });
  };

  if (state.web === none && state.queue.length) {
    const [web, ...queue] = state.queue;
    add("grant Web Lock", web!, { ...state, web: web!, queue });
  }

  if (state.handles !== none && !state.workers[state.handles]!.live) {
    add("clean up exited handles", state.handles, { ...state, handles: none });

    if (state.web !== none) add("wait for cleanup", state.web, state);
  }

  for (const [id, worker] of state.workers.entries()) {
    if (!worker.live) continue;

    const bit = 1 << id;
    const waiting = state.queue.includes(id);
    const ownsWeb = state.web === id;

    const inbox = state.workers.reduce(
      (mask, peer, index) => (peer.live && index !== id ? mask | (1 << index) : mask),
      state.inbox,
    );

    if (!waiting && !ownsWeb) add("request", id, { ...state, queue: [...state.queue, id], inbox });

    if (waiting && inbox !== state.inbox) add("retry", id, { ...state, inbox });

    if (state.inbox & bit) {
      const received = { ...state, inbox: state.inbox & ~bit };
      add("drop", id, received);
      const noticed = withWorker(received, id, { requested: waiting || ownsWeb });
      const defer = ownsWeb && (worker.primaryLock || worker.otherLock);
      add(defer ? "defer yield" : "receive", id, yieldIfRequested(noticed, id));
    }

    if (ownsWeb && !state.ready && state.handles === none) {
      let cache = worker.cache;
      let label = "acquire handles";

      if (worker.cache === "stale") {
        cache = "current";
        label = "refresh stale head";
      }

      if (worker.cache === "tombstone") {
        cache = "deleted";

        if (state.branchExists) label = "detect recreated branch";
      }

      add(label, id, withWorker({ ...state, handles: id, ready: true }, id, { cache }), "acquire");
    }

    if (ready(state, id)) {
      if (worker.cache === "closed" && state.branchExists) {
        // jOpen and SQLite's initial jRead are synchronous. Only the read's
        // tail can yield a previously requested lease before the first jLock.
        const opened = yieldIfRequested(withWorker(state, id, { cache: "current" }), id);
        add(opened.ready ? "open and read header" : "header then yield", id, opened, "open");
      }

      if (worker.cache === "deleted") add("reject deleted pager", id, state);

      if (worker.cache !== "closed" && worker.cache !== "deleted" && !worker.primaryLock) {
        add("jLock", id, withWorker(state, id, { primaryLock: true }), "pager");
      }

      if (!worker.otherLock) {
        add("lock other pager", id, withWorker(state, id, { otherLock: true }), "metadata");
      }

      if (worker.cache === "closed") {
        const next = { ...state, branchExists: !state.branchExists };

        if (state.branchExists) {
          next.workers = state.workers.map((peer): Worker => {
            return peer.cache === "current" || peer.cache === "stale"
              ? { ...peer, cache: "tombstone" }
              : peer;
          });
        }

        add(
          state.branchExists ? "delete branch" : "recreate branch",
          id,
          yieldIfRequested(next, id),
          "metadata",
        );
      }

      add("withLease", id, yieldIfRequested(state, id), "metadata");
    }

    if (worker.primaryLock) {
      add("pager read/write/truncate/sync", id, state, "pager");

      const workers = state.workers.map((peer, index): Worker => {
        return index !== id && peer.cache === "current" ? { ...peer, cache: "stale" } : peer;
      });

      add("commit head", id, { ...state, workers }, "pager");
      add(
        worker.otherLock ? "drain one lock" : "unlock",
        id,
        yieldIfRequested(withWorker(state, id, { primaryLock: false }), id),
      );
    }

    if (worker.otherLock) {
      add(
        worker.primaryLock ? "drain one lock" : "unlock",
        id,
        yieldIfRequested(withWorker(state, id, { otherLock: false }), id),
      );
    }

    if (!worker.primaryLock && worker.cache !== "closed") {
      add("close pager", id, withWorker(state, id, { cache: "closed" }));
    }

    // The Web Lock may be released before the dead worker's OPFS handles.
    add(
      "exit",
      id,
      withWorker(
        {
          ...state,
          queue: state.queue.filter((peer) => peer !== id),
          web: ownsWeb ? none : state.web,
          ready: ownsWeb ? false : state.ready,
          inbox: state.inbox & ~bit,
        },
        id,
        { ...idle, live: false },
      ),
    );
  }

  return edges;
}

function ready(state: State, worker: number) {
  return state.web === worker && state.ready;
}

function withWorker(state: State, id: number, update: Partial<Worker>): State {
  const workers = state.workers.slice();
  workers[id] = { ...workers[id]!, ...update };

  return { ...state, workers };
}

function yieldIfRequested(state: State, id: number) {
  const { requested, primaryLock, otherLock } = state.workers[id]!;

  return ready(state, id) && requested && !primaryLock && !otherLock
    ? withWorker({ ...state, web: none, handles: none, ready: false }, id, { requested: false })
    : state;
}

const cacheCode: Record<Cache, number> = {
  closed: 0,
  current: 1,
  stale: 2,
  tombstone: 3,
  deleted: 4,
};

function key(state: State) {
  let workers = 0;
  let queue = 0;

  for (const worker of state.workers) {
    const flags =
      Number(worker.live) +
      2 * Number(worker.primaryLock) +
      4 * Number(worker.otherLock) +
      8 * Number(worker.requested);

    workers = workers * 80 + cacheCode[worker.cache] * 16 + flags;
  }

  for (const worker of state.queue) queue = queue * 4 + worker + 1;

  return `${workers}/${queue}/${state.web}/${state.handles}/${+state.ready}/${state.inbox}/${+state.branchExists}`;
}
