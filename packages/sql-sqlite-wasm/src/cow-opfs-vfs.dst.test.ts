/// <reference types="node" />

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vite-plus/test";
import * as SQLite from "wa-sqlite";
import factory from "wa-sqlite/dist/wa-sqlite.mjs";
import { MemoryVFS, type MemoryFiles } from "wa-sqlite/src/examples/MemoryVFS";
import { FakeOpfs } from "../test/fake-opfs.ts";
import { seeded } from "../test/seeded.ts";
import { CowOpfsVFS } from "./cow-opfs-vfs.ts";

const require = createRequire(import.meta.url);

const wasmBinary = readFileSync(require.resolve("wa-sqlite/dist/wa-sqlite.wasm"));

const seeds = 12;

const steps = 72;

const selectRows = "SELECT id, tag, length(body), substr(hex(body), 1, 24) FROM item ORDER BY id";

const initialize = `
  CREATE TABLE item(id INTEGER PRIMARY KEY, tag TEXT NOT NULL, body BLOB);
  CREATE INDEX item_tag ON item(tag);
  INSERT INTO item VALUES(1, 'initial', zeroblob(8200)), (2, 'keep', x'abcd');`;

type Api = ReturnType<typeof SQLite.Factory>;

type Branch = { cow: number; memory: number };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it(`matches SQLite MemoryVFS after ${seeds * steps} seeded SQL and fork operations`, async () => {
  for (let seed = 1; seed <= seeds; seed++) {
    const next = seeded(seed);
    const disk = new FakeOpfs();
    installOpfs();
    const { wasm, api, vfs: cow } = await createVfs(disk);
    const memory = new MemoryVFS("memory-oracle", wasm);
    api.vfs_register(memory, false);
    const branches = new Map<string, Branch>();
    const history: string[] = [];

    async function open(name: string) {
      const pair = {
        cow: await api.open_v2(name, undefined, cow.name),
        memory: await api.open_v2(name, undefined, memory.name),
      };

      branches.set(name, pair);

      return pair;
    }

    async function fork(source: string, data: Uint8Array) {
      const name = "b" + branches.size;
      history.push(`fork ${source} -> ${name}`);
      await cow.fork(source, name);
      writeMemory(memory, name, data);
      await open(name);
    }

    async function both(name: string, pair: Branch, sql: string) {
      history.push(name + ": " + sql);
      await api.exec(pair.cow, sql);
      await api.exec(pair.memory, sql);
    }

    try {
      await both("main", await open("main"), initialize);

      for (let step = 0; step < steps; step++) {
        const [name, pair] = Array.from(branches)[next(branches.size)]!;
        const id = 1 + next(32);
        const size = [0, 9, 1300, 4093, 8231][next(5)]!;
        const tag = `s${seed}_${step}`;

        const insert = `INSERT INTO item VALUES(${id}, '${tag}', zeroblob(${size}))
          ON CONFLICT(id) DO UPDATE SET tag=excluded.tag, body=excluded.body`;

        const update = `UPDATE item SET tag='${tag}', body=cast(tag AS BLOB) WHERE id % 3=${id % 3}`;
        const remove = `DELETE FROM item WHERE id BETWEEN ${id} AND ${id + 4}`;

        switch (next(9)) {
          case 0:
          case 1:
            await both(name, pair, insert);
            break;
          case 2:
            await both(name, pair, update);
            break;
          case 3:
            await both(name, pair, remove);
            break;
          case 4:
            await both(name, pair, "VACUUM");
            break;
          case 5:
            await both(name, pair, "BEGIN; " + insert + "; " + remove + "; ROLLBACK");
            break;
          case 6:
            await both(
              name,
              pair,
              `BEGIN; ${insert}; SAVEPOINT s; ${remove};
              ROLLBACK TO s; RELEASE s; ${update}; COMMIT`,
            );
            break;
          case 7:
            if (branches.size < 5) await fork(name, readMemory(memory, name));
            else await both(name, pair, remove);
            break;
          case 8:
            if (branches.size < 5) {
              const committed = readMemory(memory, name);
              await both(name, pair, "PRAGMA cache_size=2; BEGIN; " + insert + "; " + update);
              await fork(name, committed);
              await both(name, pair, "ROLLBACK");
            } else {
              await both(name, pair, "DELETE FROM item WHERE id > 2; VACUUM");
            }

            break;
        }

        const { logicalPages } = await cow.stats();
        expect(Object.keys(logicalPages).sort()).toEqual(Array.from(branches.keys()).sort());

        for (const [branch, db] of branches) {
          expect(await rows(api, db.cow, selectRows), branch).toEqual(
            await rows(api, db.memory, selectRows),
          );
          expect(await rows(api, db.cow, "PRAGMA integrity_check"), branch).toEqual([["ok"]]);
          expect(await rows(api, db.memory, "PRAGMA integrity_check"), branch).toEqual([["ok"]]);
          const pageCount = await rows(api, db.cow, "PRAGMA page_count");
          expect(pageCount, branch).toEqual([[logicalPages[branch]]]);
          expect(pageCount, branch).toEqual(await rows(api, db.memory, "PRAGMA page_count"));
        }
      }
    } catch (cause) {
      throw new Error(`Seed ${seed}\n${history.join("\n")}`, { cause });
    } finally {
      for (const pair of branches.values()) {
        await api.close(pair.cow);
        await api.close(pair.memory);
      }

      cow.close();
      memory.close();
    }
  }
}, 15_000);

it.each([false, true])(
  "reclaims only unreachable tails when main writes later: %s",
  async (later) => {
    const disk = new FakeOpfs();
    installOpfs();
    const { api, vfs } = await createVfs(disk);
    const main = await api.open_v2("main", undefined, vfs.name);
    await api.exec(main, initialize);
    const baseline = await vfs.stats();
    const mapsBefore = disk.size("maps");
    await vfs.fork("main", "b1");
    const branch = await api.open_v2("b1", undefined, vfs.name);
    await api.exec(
      branch,
      "INSERT INTO item VALUES(3, 'ephemeral', zeroblob(24576)); UPDATE item SET tag='scratch' WHERE id=2",
    );
    await api.close(branch);

    if (later) {
      await api.exec(main, "UPDATE item SET tag='newer', body=randomblob(16384) WHERE id=1");
    }

    const expected = await rows(api, main, "SELECT id, tag, hex(body) FROM item ORDER BY id");
    const before = await vfs.stats();
    const headsBefore = disk.size("heads");
    const mapTail = disk.size("maps");
    expect(before.dataBytes).toBeGreaterThan(baseline.dataBytes);

    if (later) expect(vfs.jDelete("b1", 1)).toBe(SQLite.SQLITE_OK);
    else await vfs.deleteBranch("b1");
    const after = await vfs.stats();
    expect(disk.size("heads")).toBe(headsBefore + 4096);

    if (later) {
      expect(after.dataBytes).toBe(before.dataBytes);
      expect(disk.size("maps")).toBe(mapTail);
      expect(after.unreachablePages).toBeGreaterThan(baseline.unreachablePages);
    } else {
      const retainedMaps = Math.ceil(mapsBefore / 4096) * 4096;
      expect(after.dataBytes).toBe(baseline.dataBytes);
      expect(after.unreachablePages).toBe(baseline.unreachablePages);
      expect(disk.size("maps")).toBe(retainedMaps);
      expect(after.metadataBytes).toBe(disk.size("heads") + retainedMaps);
      expect(after.metadataBytes).toBeLessThan(before.metadataBytes);
    }

    expect(await rows(api, main, "SELECT id, tag, hex(body) FROM item ORDER BY id")).toEqual(
      expected,
    );
    expect(await rows(api, main, "PRAGMA integrity_check")).toEqual([["ok"]]);
    await api.close(main);
    vfs.close();
    disk.powerCut();
    const fresh = await createVfs(disk);
    expect(await fresh.vfs.listBranches()).toEqual(["main"]);
    const reopened = await fresh.api.open_v2("main", undefined, fresh.vfs.name);
    expect(
      await rows(fresh.api, reopened, "SELECT id, tag, hex(body) FROM item ORDER BY id"),
    ).toEqual(expected);
    expect(await rows(fresh.api, reopened, "PRAGMA integrity_check")).toEqual([["ok"]]);
    await fresh.api.close(reopened);
    fresh.vfs.close();
  },
);

it.each(["deleteBranch", "jDelete"] as const)(
  "protects a spilled transaction during %s",
  async (method) => {
    const disk = new FakeOpfs();
    installOpfs();
    const { api, vfs } = await createVfs(disk);
    const main = await api.open_v2("main", undefined, vfs.name);
    await api.exec(main, initialize);
    await vfs.fork("main", "b1");
    const branch = await api.open_v2("b1", undefined, vfs.name);
    await api.exec(
      branch,
      "INSERT INTO item VALUES(3, 'ephemeral', zeroblob(24576)); UPDATE item SET tag='scratch' WHERE id=2",
    );
    await api.close(branch);
    const committedSize = disk.size("pages");
    await api.exec(
      main,
      "PRAGMA cache_size=2; BEGIN; INSERT INTO item VALUES(4, 'pending', zeroblob(131072))",
    );
    expect(disk.size("pages")).toBeGreaterThan(committedSize);
    const expected = await rows(api, main, "SELECT id, tag, hex(body) FROM item ORDER BY id");
    const spilledSize = disk.size("pages");

    if (method === "deleteBranch") await vfs.deleteBranch("b1");
    else expect(vfs.jDelete("b1", 1)).toBe(SQLite.SQLITE_OK);
    expect(disk.size("pages")).toBe(spilledSize);
    await api.exec(main, "COMMIT");
    expect(await rows(api, main, "PRAGMA integrity_check")).toEqual([["ok"]]);
    await api.close(main);
    vfs.close();
    disk.powerCut();
    const fresh = await createVfs(disk);
    const reopened = await fresh.api.open_v2("main", undefined, fresh.vfs.name);
    expect(
      await rows(fresh.api, reopened, "SELECT id, tag, hex(body) FROM item ORDER BY id"),
    ).toEqual(expected);
    expect(await rows(fresh.api, reopened, "PRAGMA integrity_check")).toEqual([["ok"]]);
    expect(await fresh.vfs.listBranches()).toEqual(["main"]);
    await fresh.api.close(reopened);
    fresh.vfs.close();
  },
);

it.each(["deleteBranch", "jDelete"] as const)(
  "recovers SQLite after reclamation failures in %s",
  async (method) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      for (const [index, operation] of [
        "pages.truncate",
        "pages.flush",
        "maps.truncate",
        "maps.flush",
      ].entries()) {
        for (const kind of ["crash", "quota"] as const) {
          const disk = new FakeOpfs();
          installOpfs();
          const { api, vfs } = await createVfs(disk);
          const main = await api.open_v2("main", undefined, vfs.name);
          await api.exec(main, initialize);
          const expected = await rows(api, main, "SELECT id, tag, hex(body) FROM item ORDER BY id");
          await vfs.fork("main", "b1");
          const branch = await api.open_v2("b1", undefined, vfs.name);
          await api.exec(branch, "INSERT INTO item VALUES(3, 'ephemeral', zeroblob(24576))");
          await api.close(branch);
          disk.operations.length = 0;
          disk.fault = { at: 2 + index, kind, bytes: Infinity };

          if (method === "deleteBranch") await expect(vfs.deleteBranch("b1")).rejects.toThrow();
          else expect(vfs.jDelete("b1", 1)).toBe(SQLite.SQLITE_IOERR);
          expect(disk.operations.at(-1)).toBe(operation);
          await api.close(main);
          vfs.close();
          disk.powerCut();
          const fresh = await createVfs(disk);
          expect(await fresh.vfs.listBranches()).toEqual(["main"]);
          const reopened = await fresh.api.open_v2("main", undefined, fresh.vfs.name);
          expect(
            await rows(fresh.api, reopened, "SELECT id, tag, hex(body) FROM item ORDER BY id"),
          ).toEqual(expected);
          expect(await rows(fresh.api, reopened, "PRAGMA integrity_check")).toEqual([["ok"]]);
          await fresh.api.close(reopened);
          fresh.vfs.close();
        }
      }
    } finally {
      logged.mockRestore();
    }
  },
);

it("retries a dropped lease request after both local SQLite locks drain and rejects a deleted pager", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const channels = new Set<Channel>();
  let sends = 0;

  class Channel {
    onmessage?: () => void;

    constructor(readonly name: string) {
      channels.add(this);
    }

    postMessage() {
      sends++;

      if (sends === 2) return; // Drop the peer's initial request.

      for (const channel of channels) {
        if (channel !== this && channel.name === this.name) {
          queueMicrotask(() => channel.onmessage?.());
        }
      }
    }

    close() {
      channels.delete(this);
    }
  }

  vi.stubGlobal("BroadcastChannel", Channel);
  const disk = new FakeOpfs();
  installOpfs();
  const a = await createVfs(disk);
  const b = await createVfs(disk);
  const main = await a.api.open_v2("main", undefined, a.vfs.name);
  await a.api.exec(main, initialize);
  await a.vfs.fork("main", "scratch");
  const scratch = await a.api.open_v2("scratch", undefined, a.vfs.name);
  await a.api.exec(main, "BEGIN; SELECT id FROM item");
  await a.api.exec(scratch, "BEGIN; SELECT id FROM item");

  const waiting = b.vfs.deleteBranch("scratch");
  expect(sends).toBe(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(sends).toBe(3);
  await a.api.exec(main, "COMMIT");
  expect(disk.attempts("pages")).toBe(1);
  await a.api.exec(scratch, "COMMIT");
  await waiting;

  const peer = await b.api.open_v2("main", undefined, b.vfs.name);
  await b.api.exec(peer, "UPDATE item SET tag='peer' WHERE id=1");
  await b.vfs.fork("main", "scratch");
  await expect(rows(a.api, scratch, selectRows)).rejects.toMatchObject({
    code: SQLite.SQLITE_IOERR,
  });
  expect(await rows(a.api, main, "SELECT tag FROM item WHERE id=1")).toEqual([["peer"]]);
  await a.api.close(scratch);
  const reopened = await a.api.open_v2("scratch", undefined, a.vfs.name);
  expect(await rows(a.api, reopened, "SELECT tag FROM item WHERE id=1")).toEqual([["peer"]]);

  await a.api.close(reopened);
  await a.api.close(main);
  a.vfs.close();
  await b.api.close(peer);
  b.vfs.close();
});

function installOpfs() {
  vi.stubGlobal("navigator", {
    locks: navigator.locks,
    storage: { getDirectory: async () => ({ resolve: async () => ["cow-dst"] }) },
  });
}

async function createVfs(disk: FakeOpfs) {
  const wasm = await factory({ wasmBinary });
  const api = SQLite.Factory(wasm);
  const vfs = await CowOpfsVFS.create(wasm, disk.directory);
  api.vfs_register(vfs, false);

  return { wasm, api, vfs };
}

async function rows(api: Api, db: number, sql: string) {
  const result: ReturnType<Api["row"]>[] = [];
  await api.exec(db, sql, (row) => result.push(row));

  return result;
}

const rawId = -1;

const flags = SQLite.SQLITE_OPEN_READWRITE | SQLite.SQLITE_OPEN_MAIN_DB;

function readMemory(vfs: MemoryFiles, name: string) {
  const out = new DataView(new ArrayBuffer(8));
  expect(vfs.jOpen(name, rawId, flags, out)).toBe(SQLite.SQLITE_OK);

  try {
    expect(vfs.jFileSize(rawId, out)).toBe(SQLite.SQLITE_OK);
    const data = new Uint8Array(Number(out.getBigInt64(0, true)));
    expect(vfs.jRead(rawId, data, 0)).toBe(SQLite.SQLITE_OK);

    return data;
  } finally {
    vfs.jClose(rawId);
  }
}

function writeMemory(vfs: MemoryFiles, name: string, data: Uint8Array) {
  const out = new DataView(new ArrayBuffer(4));
  expect(vfs.jOpen(name, rawId, flags | SQLite.SQLITE_OPEN_CREATE, out)).toBe(SQLite.SQLITE_OK);

  try {
    expect(vfs.jWrite(rawId, data, 0)).toBe(SQLite.SQLITE_OK);
  } finally {
    vfs.jClose(rawId);
  }
}
