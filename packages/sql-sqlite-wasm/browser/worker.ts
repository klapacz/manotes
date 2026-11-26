/// <reference lib="webworker" />
import * as SQLite from "wa-sqlite";
import factory from "wa-sqlite/dist/wa-sqlite.mjs";
import wasmUrl from "wa-sqlite/dist/wa-sqlite.wasm?url";
import { CowOpfsVFS } from "../src/cow-opfs-vfs.ts";

let sql: ReturnType<typeof SQLite.Factory>;

self.onmessage = async (event: MessageEvent<{ directory: string; phaseName: string }>) => {
  const lines: string[] = [];

  try {
    const wasm = await factory({ locateFile: () => wasmUrl });
    sql = SQLite.Factory(wasm);
    const { directory, phaseName } = event.data;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(directory, { create: phaseName === "prepare" });

    if (phaseName === "torn") {
      // The preceding phase closed its handles. Tear only the final head record.
      const file = await dir.getFileHandle("heads");
      const handle = await file.createSyncAccessHandle();

      try {
        handle.write(new Uint8Array(4096).fill(37), { at: handle.getSize() });
        handle.flush();
      } finally {
        handle.close();
      }
    }

    const vfs = await CowOpfsVFS.create(wasm, dir);
    sql.vfs_register(vfs, false);
    const main = await sql.open_v2("main", undefined, vfs.name);

    if (phaseName === "interrupt") {
      const before = (await vfs.stats()).physicalPages;
      await sql.exec(main, "PRAGMA cache_size=8; BEGIN; UPDATE item SET body=randomblob(1600)");

      if ((await vfs.stats()).physicalPages <= before) {
        throw new Error("Expected a dirty cache spill");
      }

      lines.push("PASS writer spilled uncommitted pages");
      // The host terminates this worker with an open transaction and live OPFS handles.
      self.postMessage({ lines, digest: "" });

      return;
    }

    if (phaseName === "prepare") await populate(vfs, main, lines);
    const b1 = await sql.open_v2("b1", undefined, vfs.name);

    if (phaseName === "prepare") await exercise(vfs, main, b1, lines);
    equal(await vfs.listBranches(), ["b1", "main"]);
    await verify(main, b1);
    const digest = (await digestRows(main)) + (await digestRows(b1));
    await sql.close(b1);
    await sql.close(main);
    lines.push(`PASS ${phaseName} integrity main=ok b1=ok ${JSON.stringify(await vfs.stats())}`);
    vfs.close();
    self.postMessage({ lines, digest });
  } catch (error) {
    self.postMessage({ lines, error: error instanceof Error ? error.stack : String(error) });
  }
};

async function populate(vfs: CowOpfsVFS, main: number, lines: string[]) {
  const start = performance.now();
  await sql.exec(
    main,
    `
    BEGIN;
    CREATE TABLE category(id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO category VALUES (1,'tag');
    CREATE TABLE item(id INTEGER PRIMARY KEY, label TEXT, category INTEGER DEFAULT 1, body BLOB);
    CREATE INDEX by_label ON item(label);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
      INSERT INTO item(id,label,body) SELECT i,printf('row%d',i),randomblob(1600) FROM n;
    COMMIT;`,
  );
  lines.push(`PASS populate and commit 2000 rows ${Math.round(performance.now() - start)} ms`);
  const before = await vfs.stats();
  const forkStart = performance.now();
  await vfs.fork("main", "b1");
  const forkMs = performance.now() - forkStart;
  const after = await vfs.stats();
  equal(after.physicalPages, before.physicalPages);
  equal(after.metadataBytes - before.metadataBytes, 4096);

  if (after.physicalPages < 500) throw new Error("Expected a multi-megabyte fixture");
  lines.push(
    `PASS fork ${forkMs.toFixed(2)} ms, physical ${before.physicalPages} -> ${after.physicalPages}, metadata +4096 bytes`,
  );
}

async function exercise(vfs: CowOpfsVFS, main: number, b1: number, lines: string[]) {
  const start = performance.now();
  await sql.exec(
    main,
    `BEGIN; UPDATE item SET label='A' WHERE id=1;
    DELETE FROM item WHERE id=2; INSERT INTO item(id,label) VALUES(2001,'M1'); COMMIT;`,
  );
  await sql.exec(
    b1,
    `BEGIN; UPDATE item SET label='C' WHERE id=3;
    INSERT INTO item(id,label) VALUES(2002,'B1'); COMMIT;`,
  );
  lines.push(`PASS two branch write transactions ${Math.round(performance.now() - start)} ms`);
  await sql.exec(
    b1,
    `BEGIN; UPDATE item SET label='saved' WHERE id=4;
    SAVEPOINT s1; DELETE FROM item WHERE id=4; ROLLBACK TO s1; RELEASE s1; COMMIT;
    BEGIN; DELETE FROM item WHERE id=4; ROLLBACK;`,
  );
  await verify(main, b1);
  lines.push("PASS two-way isolation, indexed join, JSON, savepoint and rollback");
  const committed = await digestRows(b1);
  const original = (await digestRows(main)) + committed;
  const beforeSpill = (await vfs.stats()).physicalPages;
  await sql.exec(b1, "PRAGMA cache_size=8; BEGIN; UPDATE item SET body=NULL WHERE id<=100");

  if ((await vfs.stats()).physicalPages <= beforeSpill) throw new Error("Expected dirty b1 pages");
  await vfs.fork("b1", "b2");
  let b2 = await sql.open_v2("b2", undefined, vfs.name);
  equal(await digestRows(b2), committed);
  await sql.exec(b1, "ROLLBACK");
  equal(await digestRows(b1), committed);
  lines.push("PASS fork during a spilled transaction sees the committed snapshot");
  const big = Number(await scalar(b2, "PRAGMA page_count"));
  await sql.exec(b2, "DELETE FROM item WHERE id>4; VACUUM");
  await sql.close(b2);
  b2 = await sql.open_v2("b2", SQLite.SQLITE_OPEN_READWRITE, vfs.name);
  const small = Number(await scalar(b2, "PRAGMA page_count"));
  equal((await vfs.stats()).logicalPages.b2, small);
  equal(await scalar(b2, "PRAGMA integrity_check"), "ok");

  if (small >= big) throw new Error("VACUUM did not shrink b2");
  await sql.exec(b2, `INSERT INTO item(id,label,body) VALUES(5000,'nested',zeroblob(100000));`);
  const grown = Number(await scalar(b2, "PRAGMA page_count"));

  if (grown <= small) throw new Error("b2 did not regrow");
  equal(
    await scalar(b2, "SELECT group_concat(id) FROM (SELECT id FROM item ORDER BY id)"),
    "1,2,3,4,5000",
  );
  equal(await scalar(b2, "SELECT label FROM item WHERE id=4"), "saved");
  equal(await scalar(b2, "PRAGMA integrity_check"), "ok");
  await sql.close(b2);
  await vfs.deleteBranch("b2");
  equal((await digestRows(main)) + (await digestRows(b1)), original);
  lines.push(
    `PASS nested fork, VACUUM and regrowth ${big} -> ${small} -> ${grown} pages, integrity=ok, delete b2`,
  );
  await byteRanges(vfs);
  lines.push("PASS cross-page write, partial-page truncate, sparse regrowth and EOF zero-fill");
}

async function byteRanges(vfs: CowOpfsVFS) {
  await vfs.fork("main", "scratch");
  const id = -1;
  const out = new DataView(new ArrayBuffer(8));
  equal(vfs.jOpen("scratch", id, SQLite.SQLITE_OPEN_MAIN_DB, out), SQLite.SQLITE_OK);
  equal(vfs.jOpen("scratch", -2, SQLite.SQLITE_OPEN_MAIN_DB, out), SQLite.SQLITE_BUSY);
  equal(vfs.jLock(id, SQLite.SQLITE_LOCK_RESERVED), SQLite.SQLITE_OK);
  equal(vfs.jCheckReservedLock(id, out), SQLite.SQLITE_OK);
  equal(out.getInt32(0, true), 1);
  equal(vfs.jUnlock(id, SQLite.SQLITE_LOCK_SHARED), SQLite.SQLITE_OK);
  equal(vfs.jCheckReservedLock(id, out), SQLite.SQLITE_OK);
  equal(out.getInt32(0, true), 0);
  equal(vfs.jTruncate(id, 0), SQLite.SQLITE_OK);
  equal(vfs.jWrite(id, Uint8Array.of(1, 2, 3, 4), 4094), SQLite.SQLITE_OK);
  equal(vfs.jTruncate(id, 4095), SQLite.SQLITE_OK);
  equal(vfs.jTruncate(id, 4098), SQLite.SQLITE_OK);
  const bytes = new Uint8Array(6).fill(255);
  equal(vfs.jRead(id, bytes, 4093), SQLite.SQLITE_IOERR_SHORT_READ);
  equal(Array.from(bytes), [0, 1, 0, 0, 0, 0]);
  vfs.jClose(id);
  await vfs.deleteBranch("scratch");
  equal(vfs.jOpen("scratch", id, SQLite.SQLITE_OPEN_MAIN_DB, out), SQLite.SQLITE_CANTOPEN);
  equal(
    vfs.jOpen("scratch", id, SQLite.SQLITE_OPEN_MAIN_DB | SQLite.SQLITE_OPEN_CREATE, out),
    SQLite.SQLITE_OK,
  );
  equal(vfs.jAccess("scratch", SQLite.SQLITE_ACCESS_EXISTS, out), SQLite.SQLITE_OK);
  equal(out.getInt32(0, true), 1);
  equal(vfs.jClose(id), SQLite.SQLITE_OK);
  equal(vfs.jDelete("scratch", 1), SQLite.SQLITE_OK);
  equal(vfs.jAccess("scratch", SQLite.SQLITE_ACCESS_EXISTS, out), SQLite.SQLITE_OK);
  equal(out.getInt32(0, true), 0);
}

async function verify(main: number, b1: number) {
  const rows = `SELECT json_group_array(json_array(id,label)) FROM
    (SELECT id,label FROM item WHERE id<=4 OR id>2000 ORDER BY id)`;

  equal(await scalar(main, rows), '[[1,"A"],[3,"row3"],[4,"row4"],[2001,"M1"]]');
  equal(await scalar(b1, rows), '[[1,"row1"],[2,"row2"],[3,"C"],[4,"saved"],[2002,"B1"]]');
  equal(
    await scalar(
      b1,
      `SELECT json_group_array(c.title) FROM item i INDEXED BY by_label
    JOIN category c ON i.category=c.id WHERE i.label='B1'`,
    ),
    '["tag"]',
  );

  for (const db of [main, b1]) equal(await scalar(db, "PRAGMA integrity_check"), "ok");
}

async function scalar(db: number, query: string) {
  const rows: string[] = [];
  await sql.exec(db, query, (row) => rows.push(String(row[0])));

  if (rows.length !== 1) throw new Error(`Expected one row for ${query}: ${rows.join(", ")}`);

  return rows[0];
}

async function digestRows(db: number) {
  const text = await scalar(
    db,
    `SELECT json_group_array(json_array(id,label,category,hex(body))) FROM
    (SELECT * FROM item ORDER BY id)`,
  );

  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return Array.from(new Uint8Array(bytes)).join(",");
}

function equal<T>(actual: T, expected: T) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
