import type { PeerRequest } from "./peer.ts";

export async function multiWorker(lines: string[]) {
  const directory = "cow-peers-" + crypto.randomUUID();
  const a = peer();
  const b = peer();
  const start = performance.now();

  try {
    await Promise.all([a.start(directory), b.start(directory)]);
    await b.sql("SELECT count(*) FROM sqlite_schema");
    await a.sql(`BEGIN; CREATE TABLE counter(n INTEGER); INSERT INTO counter VALUES(1);
      CREATE TABLE blocks(body BLOB);
      WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<128)
      INSERT INTO blocks SELECT zeroblob(1600) FROM nums; COMMIT`);
    check(await b.sql("SELECT n FROM counter"), "1");
    const version = await b.sql("PRAGMA data_version");
    await a.call({ op: "fork", branch: "main", name: "b1" });
    check(await b.call({ op: "list" }), "b1,main");
    check(await b.sql("SELECT n FROM counter", "b1"), "1");
    await a.sql("UPDATE counter SET n=2");
    check(await b.sql("SELECT n FROM counter"), "2");

    if ((await b.sql("PRAGMA data_version")) === version) {
      throw new Error("Pager version stayed stale");
    }

    lines.push(
      `PASS two workers open same store, schema/fork visible and warm pager refreshed ${ms(start)} ms`,
    );

    const interleaved = performance.now();
    await Promise.all([
      a.sql(
        "BEGIN IMMEDIATE; UPDATE counter SET n=n+1; UPDATE blocks SET body=zeroblob(1300) WHERE rowid<=16; COMMIT",
      ),
      b.sql(
        "BEGIN IMMEDIATE; UPDATE counter SET n=n+10; UPDATE blocks SET body=zeroblob(1200) WHERE rowid<=16; COMMIT",
        "b1",
      ),
    ]);
    check(await b.sql("SELECT n FROM counter"), "3");
    check(await a.sql("SELECT n FROM counter", "b1"), "11");
    lines.push(`PASS interleaved short transactions on different branches ${ms(interleaved)} ms`);

    const serial = performance.now();
    await a.sql("BEGIN IMMEDIATE; UPDATE counter SET n=n+1");
    await a.sql("BEGIN; SELECT n FROM counter", "b1");
    const waiter = b.sql("UPDATE counter SET n=n+1; SELECT n FROM counter");
    await queued(directory);
    await a.sql("COMMIT");
    // The peer remains queued until the last local pager drops its lock.
    await queued(directory);
    check(await a.sql("SELECT n FROM counter; COMMIT", "b1"), "11");
    check(await waiter, "5");
    check(await a.sql("SELECT n FROM counter"), "5");
    lines.push(`PASS queued same-branch writer preserved both increments ${ms(serial)} ms`);

    await a.call({ op: "fork", branch: "b1", name: "scratch" });
    check(await b.sql("SELECT n FROM counter", "scratch"), "11");

    const refusal = await b.call({ op: "delete", branch: "scratch" }).then(
      () => "",
      (error: Error) => error.message,
    );

    check(refusal, "Branch is open: scratch");
    await a.call({ op: "delete", branch: "scratch" });
    check(await b.call({ op: "list" }), "b1,main");
    await a.call({ op: "fork", branch: "main", name: "scratch" });

    const stale = await b.sql("UPDATE counter SET n=999", "scratch").then(
      () => false,
      () => true,
    );

    if (!stale) throw new Error("Deleted connection wrote to recreated branch");
    await b.call({ op: "close", branch: "scratch" });
    check(await b.sql("SELECT n FROM counter", "scratch"), "5");
    await b.call({ op: "close", branch: "scratch" });
    await a.call({ op: "delete", branch: "scratch" });
    lines.push("PASS local delete guard, remote deletion and stale connection after name reuse");

    const before = Number(await a.call({ op: "pages" }));
    await a.sql(
      "PRAGMA cache_size=3; BEGIN IMMEDIATE; UPDATE counter SET n=999; UPDATE blocks SET body=randomblob(1600)",
    );

    if (Number(await a.call({ op: "pages" })) <= before) {
      throw new Error("Expected uncommitted pages");
    }

    const survivor = b.sql("UPDATE counter SET n=n+1; SELECT n FROM counter");
    await queued(directory);
    const killed = performance.now();
    a.kill();
    check(await survivor, "6");
    await verify(b);
    lines.push(
      `PASS killed worker holding transaction and OPFS handle, queued survivor committed, integrity main=ok b1=ok ${ms(killed)} ms`,
    );
    await b.call({ op: "stop" });
    b.kill();
    const reloaded = peer();

    try {
      const reload = performance.now();
      await reloaded.start(directory);
      await verify(reloaded);
      lines.push(
        `PASS full peer reload, committed values main=6 b1=11, integrity main=ok b1=ok ${ms(reload)} ms`,
      );
      await reloaded.call({ op: "stop" });
    } finally {
      reloaded.kill();
    }
  } finally {
    a.kill();
    b.kill();
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(directory, { recursive: true });
  }
}

async function verify(worker: ReturnType<typeof peer>) {
  check(await worker.call({ op: "list" }), "b1,main");

  for (const [branch, value] of [
    ["main", "6"],
    ["b1", "11"],
  ] as const) {
    check(await worker.sql("SELECT n FROM counter", branch), value);
    const bytes = branch === "main" ? 1300 : 1200;
    check(
      await worker.sql(
        `SELECT count(*) FROM blocks WHERE body=zeroblob(CASE WHEN rowid<=16 THEN ${bytes} ELSE 1600 END)`,
        branch,
      ),
      "128",
    );
    check(await worker.sql("PRAGMA integrity_check", branch), "ok");
  }
}

async function queued(directory: string) {
  const until = performance.now() + 10000;
  const name = "manotes-cow:" + JSON.stringify([directory]);

  while (performance.now() < until) {
    if ((await navigator.locks.query()).pending?.some((lock) => lock.name === name)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error("Second worker never queued for main");
}

function peer() {
  const worker = new Worker(new URL("./peer.ts", import.meta.url), { type: "module" });

  async function call(request: PeerRequest) {
    const { port1, port2 } = new MessageChannel();
    const response = Promise.withResolvers<string>();
    const timer = setTimeout(() => response.reject(new Error(request.op + " timed out")), 30000);
    port1.onmessage = (event: MessageEvent<{ value: string; error?: string }>) => {
      if (event.data.error) response.reject(new Error(event.data.error));
      else response.resolve(event.data.value);
    };

    try {
      worker.postMessage(request, [port2]);

      return await response.promise;
    } finally {
      clearTimeout(timer);
      port1.close();
    }
  }

  return {
    call,
    start: (directory: string) => call({ op: "start", directory }),
    sql: (sql: string, branch = "main") => call({ op: "sql", sql, branch }),
    kill: () => worker.terminate(),
  };
}

function check(actual: string, expected: string) {
  if (actual !== expected) throw new Error(`Expected ${expected}, got ${actual}`);
}

function ms(start: number) {
  return Math.round(performance.now() - start);
}
