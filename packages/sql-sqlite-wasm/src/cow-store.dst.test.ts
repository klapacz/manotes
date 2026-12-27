import { expect, it, vi } from "vite-plus/test";
import { FakeOpfs, PowerCut, type Fault } from "../test/fake-opfs.ts";
import { seeded } from "../test/seeded.ts";
import { CowStore, type CowFile } from "./cow-store.ts";

const PAGE = 4096;

const seeds = 64;

const steps = 192;

const boundaries = [
  "pages.write",
  "pages.write",
  "pages.flush",
  "maps.write",
  "maps.flush",
  "heads.write",
  "heads.flush",
];

it("recovers either atomic snapshot at every write and flush of a cross-page commit", async () => {
  let cases = 0;

  for (const [at, operation] of boundaries.entries()) {
    const length = operation.startsWith("maps") ? 8 : PAGE;
    const cuts = new Set([0, 1, length >>> 1, length - 1, length, Infinity]);

    if (operation === "heads.write" || operation === "heads.flush") {
      for (const byte of [7, 8, 15, 16, 17, 20, PAGE - 4, PAGE - 3, PAGE - 2]) cuts.add(byte);
    }

    for (const bytes of cuts) {
      const { disk, store, before, after } = await fixture();
      disk.fault = { at, kind: "crash", bytes };
      expect(() => change(store)).toThrow(PowerCut);
      expect(disk.operations.at(-1)).toBe(operation);
      const fresh = new CowStore(disk.directory);
      await fresh.acquire(() => {});
      const published = operation.startsWith("heads") && bytes >= PAGE;
      verify(fresh, disk, published ? after : before);
      expect(disk.durableSize("heads")).toBe((published ? 4 : 3) * PAGE);
      fresh.release();
      cases++;
    }
  }

  expect(cases).toBe(60);
});

it("rejects short writes and quota failures without changing a committed branch", async () => {
  let cases = 0;

  for (const [at, operation] of boundaries.entries()) {
    const kinds = operation.endsWith(".write")
      ? (["short", "quota"] as const)
      : (["quota"] as const);

    for (const kind of kinds) {
      const { disk, store, before } = await fixture();
      disk.fault = { at, kind, bytes: 1 };
      expect(() => change(store)).toThrow(
        kind === "short"
          ? "Short OPFS write"
          : expect.objectContaining({ name: "QuotaExceededError" }),
      );
      store.release();

      // A quota failure in the final flush leaves a complete but non-durable record.
      if (operation === "heads.flush") disk.powerCut();
      await store.acquire(() => {});
      verify(store, disk, before);
      store.fork("main", "retry");
      before.set("retry", before.get("main")!);
      verify(store, disk, before);
      store.release();
      cases++;
    }
  }

  expect(cases).toBe(11);
});

it("backs off on busy handles and refreshes past a peer's deletion and torn final record", async () => {
  vi.useFakeTimers();

  try {
    const disk = new FakeOpfs();
    const first = new CowStore(disk.directory);
    const second = new CowStore(disk.directory);
    await first.acquire(() => {});
    first.fork("main", "scratch");
    first.release();

    disk.block("pages", 2);
    disk.block("maps", 1);
    const start = performance.now();
    const acquire = second.acquire(() => {});
    await vi.runAllTimersAsync();
    await acquire;
    expect(performance.now() - start).toBe(4 + 8 + 4);
    expect(disk.attempts("pages")).toBe(4);
    expect(disk.attempts("maps")).toBe(3);

    second.deleteBranch("scratch");
    second.fork("main", "scratch");
    const changed = second.openFile("scratch");
    changed.write(Uint8Array.of(19), PAGE + 2);
    changed.commit();
    disk.fault = { at: disk.operations.length, kind: "crash", bytes: PAGE - 2 };
    expect(() => second.fork("scratch", "torn")).toThrow(PowerCut);

    const deleted: string[] = [];
    await first.acquire((name) => deleted.push(name));
    expect(deleted).toEqual(["scratch"]);
    expect(first.heads.has("torn")).toBe(false);
    expect(disk.size("heads")).toBe(5 * PAGE);
    expect(disk.durableSize("heads")).toBe(5 * PAGE);
    const bytes = new Uint8Array(3);
    expect(first.openFile("scratch").read(bytes, PAGE)).toBe(3);
    expect(Array.from(bytes)).toEqual([0, 0, 19]);
    first.release();
  } finally {
    vi.useRealTimers();
  }
});

it("truncates empty tails without growing files or flushing unchanged tails", async () => {
  const { disk, store } = await fixture();
  const before = store.stats();
  store.deleteBranch("sibling");
  expect(store.stats().dataBytes).toBe(before.dataBytes);
  expect(disk.operations).toEqual(["heads.write", "heads.flush"]);
  store.deleteBranch("main");
  expect(disk.size("pages")).toBe(0);
  expect(disk.size("maps")).toBe(0);
  expect(disk.size("heads")).toBe(5 * PAGE);
  const at = disk.operations.length;
  store.create("empty");
  store.deleteBranch("empty");
  expect(disk.operations.slice(at)).toEqual([
    "heads.write",
    "heads.flush",
    "heads.write",
    "heads.flush",
  ]);
  store.release();
});

it("retains every live sparse map across page boundaries", async () => {
  const disk = new FakeOpfs();
  const store = new CowStore(disk.directory);
  await store.acquire(() => {});
  const main = store.openFile("main");
  main.write(Uint8Array.of(42), 1024 * PAGE);
  main.commit();
  store.fork("main", "b1");
  const branch = store.openFile("b1");
  branch.write(Uint8Array.of(71), 0);
  branch.commit();
  store.fork("b1", "b2");
  const retained = store.openFile("b2");
  retained.write(Uint8Array.of(93), PAGE);
  retained.commit();
  const size = disk.size("pages");
  store.deleteBranch("b1");
  expect(disk.size("pages")).toBe(size);
  const byte = new Uint8Array(1);
  expect(retained.read(byte, PAGE)).toBe(1);
  expect(byte[0]).toBe(93);
  store.deleteBranch("b2");
  expect(disk.size("pages")).toBe(PAGE);
  expect(disk.size("maps")).toBe(2 * PAGE);
  expect(main.read(byte, 1024 * PAGE)).toBe(1);
  expect(byte[0]).toBe(42);
  store.release();
});

it("preserves a dirty working map while reclaiming a deleted branch's map tail", async () => {
  const { disk, store, before } = await fixture();
  const branch = store.openFile("sibling");
  branch.write(new Uint8Array(PAGE).fill(71), PAGE);
  branch.commit();
  const main = store.openFile("main");
  const bytes = new Uint8Array(2 * PAGE).fill(93);
  main.write(bytes, 0);
  const size = disk.size("pages");
  store.deleteBranch("sibling", [main]);
  expect(disk.size("pages")).toBe(size);
  expect(disk.size("maps")).toBe(PAGE);
  main.commit();
  before.delete("sibling");
  before.set("main", { bytes, pages: [3, 4] });
  verify(store, disk, before);
  store.release();
  disk.powerCut();
  const fresh = new CowStore(disk.directory);
  await fresh.acquire(() => {});
  verify(fresh, disk, before);
  fresh.release();
});

it("recovers deletion at every tombstone and tail truncation boundary", async () => {
  const operations = [
    "heads.write",
    "heads.flush",
    "pages.truncate",
    "pages.flush",
    "maps.truncate",
    "maps.flush",
  ];

  for (const [at, operation] of operations.entries()) {
    for (const bytes of [0, Infinity]) {
      for (const kind of ["crash", "quota"] as const) {
        const { disk, store, before } = await fixture();
        const branch = store.openFile("sibling");
        const bytesBefore = new Uint8Array(2 * PAGE).fill(71);
        branch.write(bytesBefore, 0);
        branch.commit();
        before.set("sibling", { bytes: bytesBefore, pages: [2, 3] });
        disk.operations.length = 0;
        disk.fault = { at, kind, bytes };
        expect(() => store.deleteBranch("sibling")).toThrow();
        expect(disk.operations.at(-1)).toBe(operation);

        if (kind === "quota") {
          if (at >= 2) {
            // Reclamation failed after publication. The store must retain the tombstone.
            expect(store.heads.has("sibling")).toBe(false);
            store.fork("main", "retry");
            before.set("retry", before.get("main")!);
          }

          store.release();
          disk.powerCut();
        }

        if (at >= 2 || (kind === "crash" && bytes === Infinity)) before.delete("sibling");
        const fresh = new CowStore(disk.directory);
        await fresh.acquire(() => {});
        verify(fresh, disk, before);
        fresh.release();
      }
    }
  }
});

it(`checks every branch after ${seeds * steps} seeded operations and crash recoveries`, async () => {
  for (let seed = 1; seed <= seeds; seed++) {
    const next = seeded(seed);

    const trace: Command[] = Array.from({ length: steps }, () => ({
      action: actions[next(actions.length)]!,
      branch: next(120),
      offset: next(3 * PAGE),
      size: next(PAGE + 2),
      byte: 1 + next(255),
      faultAt: next(4) ? -1 : next(7),
      cut: next(3) ? next(PAGE) : Infinity,
    }));

    try {
      await replay(trace);
    } catch (error) {
      const reduced = await shrink(trace);
      // Replay to report the failure at the end of the reduced trace.
      await replay(reduced).catch((cause: Error) => {
        throw new Error(
          `Seed ${seed}, reduced trace ${JSON.stringify(reduced, (_, value) => (value === Infinity ? "full" : value))}`,
          { cause },
        );
      });
      throw error;
    }
  }
}, 15_000);

type Snapshot = { bytes: Uint8Array; pages: (number | undefined)[] };

type Oracle = Map<string, Snapshot>;

const empty = (): Snapshot => ({ bytes: new Uint8Array(), pages: [] });

async function fixture() {
  const disk = new FakeOpfs();
  const store = new CowStore(disk.directory);
  await store.acquire(() => {});
  const initial = Uint8Array.of(11, 22, 33);
  const file = store.openFile("main");
  file.write(initial, 0);
  file.commit();
  store.fork("main", "sibling");

  const base = { bytes: initial, pages: [1] };

  const before: Oracle = new Map([
    ["main", base],
    ["sibling", base],
  ]);

  const after = new Map(before);
  after.set("main", write(base, PAGE - 2, Uint8Array.of(1, 2, 3, 4), 1));
  disk.operations.length = 0;

  return { disk, store, before, after };
}

function change(store: CowStore) {
  const file = store.openFile("main");
  file.write(Uint8Array.of(1, 2, 3, 4), PAGE - 2);
  file.commit();
}

const actions = [
  "write",
  "write",
  "truncate",
  "commit",
  "fork",
  "abandon",
  "delete",
  "rotate",
] as const;

type Command = {
  action: (typeof actions)[number];
  branch: number;
  offset: number;
  size: number;
  byte: number;
  faultAt: number;
  cut: number;
};

async function replay(trace: readonly Command[]) {
  const disk = new FakeOpfs();
  const workers = Array.from({ length: 3 }, () => new CowStore(disk.directory));
  let worker = 0;
  let store = workers[worker]!;
  let committed: Oracle = new Map([["main", empty()]]);
  const working = new Map<string, { file: CowFile; snapshot: Snapshot }>();
  await store.acquire(() => {});

  for (const [step, command] of trace.entries()) {
    const names = Array.from(committed.keys()).sort();
    const name = names[command.branch % names.length]!;
    const snapshot = committed.get(name)!;
    const draft = working.get(name) ?? { file: store.openFile(name), snapshot };
    const next = new Map(committed);
    disk.fault =
      command.faultAt < 0
        ? undefined
        : ({
            at: disk.operations.length + command.faultAt,
            kind: "crash",
            bytes: command.cut,
          } satisfies Fault);

    try {
      switch (command.action) {
        case "write": {
          const bytes = new Uint8Array(command.size).fill(command.byte);

          const expected = write(
            draft.snapshot,
            command.offset,
            bytes,
            Math.ceil(disk.size("pages") / PAGE),
          );

          draft.file.write(bytes, command.offset);
          working.set(name, { file: draft.file, snapshot: expected });
          break;
        }

        case "truncate": {
          const size = command.offset;
          const expected = truncate(draft.snapshot, size, Math.ceil(disk.size("pages") / PAGE));
          draft.file.truncate(size);
          working.set(name, { file: draft.file, snapshot: expected });
          break;
        }

        case "commit":
          next.set(name, draft.snapshot);
          draft.file.commit();
          working.delete(name);
          break;
        case "fork": {
          const destination = "b" + (command.branch % 5);

          if (!committed.has(destination)) {
            next.set(destination, snapshot);
            store.fork(name, destination);
          }

          break;
        }

        case "delete":
          if (name === "main") break;
          next.delete(name);
          store.deleteBranch(
            name,
            Array.from(working.values(), ({ file }) => file),
          );
          working.delete(name);
          break;
        case "abandon":
          working.delete(name);
          break;
        case "rotate":
          store.release();
          working.clear();
          worker = (worker + 1 + (command.branch % (workers.length - 1))) % workers.length;
          store = workers[worker]!;
          await store.acquire(() => {});
          break;
      }

      committed = next;
    } catch (error) {
      if (!(error instanceof PowerCut)) throw error;
      working.clear();
      store = new CowStore(disk.directory);
      workers[worker] = store;
      await store.acquire(() => {});
      committed = matches(store, next) ? next : committed;
    } finally {
      disk.fault = undefined;
    }

    verify(store, disk, committed, "step " + step);

    for (const { file, snapshot: expected } of working.values()) {
      expect(fileMatches(file, expected), "uncommitted " + file.name + " at step " + step).toBe(
        true,
      );
    }
  }

  store.release();
}

function write(base: Snapshot, offset: number, data: Uint8Array, physical: number): Snapshot {
  if (!data.length) return base;
  const bytes = new Uint8Array(Math.max(base.bytes.length, offset + data.length));
  bytes.set(base.bytes);
  bytes.set(data, offset);
  const pages = base.pages.slice();

  for (let i = Math.floor(offset / PAGE); i <= Math.floor((offset + data.length - 1) / PAGE); i++) {
    pages[i] = ++physical;
  }

  return { bytes, pages };
}

function truncate(base: Snapshot, size: number, physical: number): Snapshot {
  const bytes = new Uint8Array(size);
  bytes.set(base.bytes.subarray(0, size));
  const pages = base.pages.slice(0, Math.ceil(size / PAGE));

  if (size < base.bytes.length && size % PAGE) pages[Math.floor(size / PAGE)] = physical + 1;

  return { bytes, pages };
}

function verify(store: CowStore, disk: FakeOpfs, expected: Oracle, context = "reopened store") {
  expect(matches(store, expected), context).toBe(true);
  const stats = store.stats();
  const physicalPages = Math.ceil(disk.size("pages") / PAGE);
  const reachable = new Set<number>();
  const logicalPages = new Map<string, number>();

  for (const [name, snapshot] of expected) {
    logicalPages.set(name, Math.ceil(snapshot.bytes.length / PAGE));

    for (const id of snapshot.pages) if (id) reachable.add(id);
  }

  expect(stats).toEqual({
    physicalPages,
    unreachablePages: physicalPages - reachable.size,
    logicalPages: Object.fromEntries(logicalPages),
    dataBytes: disk.size("pages"),
    metadataBytes: disk.size("maps") + disk.size("heads"),
  });
}

function matches(store: CowStore, expected: Oracle) {
  if (store.heads.size !== expected.size) return false;

  for (const [name, snapshot] of expected) {
    if (!store.heads.has(name) || !fileMatches(store.openFile(name), snapshot)) return false;
  }

  return true;
}

function fileMatches(file: CowFile, expected: Snapshot) {
  const bytes = new Uint8Array(expected.bytes.length + 7).fill(255);

  return (
    file.size === expected.bytes.length &&
    file.read(bytes, 0) === expected.bytes.length &&
    expected.bytes.every((byte, index) => bytes[index] === byte) &&
    bytes.subarray(expected.bytes.length).every((byte) => byte === 0)
  );
}

async function shrink(trace: Command[]) {
  for (let chunk = Math.ceil(trace.length / 2); chunk >= 1; chunk = Math.floor(chunk / 2)) {
    for (let start = 0; start < trace.length;) {
      const candidate = trace.slice(0, start).concat(trace.slice(start + chunk));

      try {
        await replay(candidate);
        start += chunk;
      } catch {
        trace = candidate;
      }
    }
  }

  return trace;
}
