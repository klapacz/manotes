import * as SQLite from "wa-sqlite";
import factory from "wa-sqlite/dist/wa-sqlite.mjs";
import wasmUrl from "wa-sqlite/dist/wa-sqlite.wasm?url";
import { CowOpfsVFS } from "../src/cow-opfs-vfs.ts";

export type PeerRequest =
  | { op: "start"; directory: string }
  | { op: "sql"; branch: string; sql: string }
  | { op: "fork"; branch: string; name: string }
  | { op: "delete" | "close"; branch: string }
  | { op: "list" | "pages" | "stop" };

const connections = new Map<string, number>();

let api: ReturnType<typeof SQLite.Factory>;

let vfs: CowOpfsVFS;

self.onmessage = async (event: MessageEvent<PeerRequest>) => {
  const request = event.data;
  const reply = event.ports[0]!;

  try {
    reply.postMessage({ value: await execute(request) });
  } catch (error) {
    reply.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};

async function execute(request: PeerRequest) {
  switch (request.op) {
    case "start": {
      const wasm = await factory({ locateFile: () => wasmUrl });
      api = SQLite.Factory(wasm);
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(request.directory, { create: true });
      vfs = await CowOpfsVFS.create(wasm, directory);
      api.vfs_register(vfs, false);
      connections.set("main", await api.open_v2("main", undefined, vfs.name));
      break;
    }

    case "sql": {
      let db = connections.get(request.branch);

      if (!db) {
        db = await api.open_v2(request.branch, SQLite.SQLITE_OPEN_READWRITE, vfs.name);
        connections.set(request.branch, db);
      }

      const rows: string[] = [];
      await api.exec(db, request.sql, (row) => rows.push(row.join(",")));

      return rows.join("\n");
    }

    case "fork":
      await vfs.fork(request.branch, request.name);
      break;
    case "delete":
      await vfs.deleteBranch(request.branch);
      break;
    case "close":
      await api.close(connections.get(request.branch)!);
      connections.delete(request.branch);
      break;
    case "list":
      return (await vfs.listBranches()).join(",");
    case "pages":
      return String((await vfs.stats()).physicalPages);
    case "stop":
      for (const db of connections.values()) await api.close(db);
      connections.clear();
      vfs.close();
      break;
  }

  return "";
}
