/**
 * Adapted from Effect's `packages/sql/sqlite-wasm/src/OpfsWorker.ts`; the
 * copied revision was not recorded. Local changes use cooperative OPFS and
 * broadcast update notifications across tabs, and dispatch with Effect Match.
 */
/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- Preserve the copied Effect worker's dynamic message and wa-sqlite glue. */

/**
 * @since 1.0.0
 */
/// <reference lib="webworker" />
import * as WaSqlite from "wa-sqlite";
import SQLiteESMFactory from "wa-sqlite/dist/wa-sqlite.mjs";
import wasmUrl from "wa-sqlite/dist/wa-sqlite.wasm?url";
import { Effect, Match } from "effect";
import { classifySqliteError, SqlError } from "effect/sql/SqlError";
import { CowOpfsVFS } from "./cow-opfs-vfs.js";
import type { OpfsWorkerMessage } from "./internal/opfs-worker.js";

const classifyError = (cause: unknown, message: string, operation: string) => {
  return classifySqliteError(cause, { message, operation });
};

/**
 * @category models
 * @since 1.0.0
 */
export interface OpfsWorkerConfig {
  readonly port: EventTarget & Pick<MessagePort, "postMessage" | "close">;
  readonly dbName: string;
  readonly branch: string;
}

/**
 * @category constructor
 * @since 1.0.0
 */
export const run = (options: OpfsWorkerConfig): Effect.Effect<void, SqlError> => {
  return Effect.gen(function* () {
    const { branch } = options;
    const factory = yield* Effect.promise(() => SQLiteESMFactory({ locateFile: () => wasmUrl }));
    const sqlite3 = WaSqlite.Factory(factory);

    const vfs = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const root = await navigator.storage.getDirectory();
          const directory = await root.getDirectoryHandle(options.dbName, { create: true });
          const vfs = await CowOpfsVFS.create(factory, directory);
          sqlite3.vfs_register(vfs, false);

          return vfs;
        },
        catch: (cause) => {
          return new SqlError({
            reason: classifyError(cause, "Failed to initialize COW OPFS VFS", "openDatabase"),
          });
        },
      }),
      (vfs) => Effect.sync(() => vfs.close()),
    );

    const db = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => sqlite3.open_v2(branch, undefined, vfs.name),
        catch: (cause) => {
          return new SqlError({
            reason: classifyError(cause, "Failed to open database", "openDatabase"),
          });
        },
      }),
      (db) => {
        return Effect.promise(async () => {
          await sqlite3.close(db);
        });
      },
    );

    return yield* Effect.callback<void>((resume) => {
      let updateBroadcast: BroadcastChannel | undefined;
      let queue = Promise.resolve();

      const handleMessage = async (event: any) => {
        let messageId: number = -1; // custom: initialized here for catch block
        const message = event.data as OpfsWorkerMessage;

        try {
          // Commands use the tuple's first element as their discriminator.
          await Match.value(message).pipe(
            Match.discriminator("0")("close", () => {
              updateBroadcast?.close();
              options.port.close();

              resume(Effect.void);
            }),
            Match.discriminator("0")("import", ([, id, data]) => {
              messageId = id;
              (sqlite3 as any).deserialize(db, "main", data, data.length, data.length, 1 | 2);
              options.port.postMessage([id, void 0, void 0]);
            }),
            Match.discriminator("0")("export", ([, id]) => {
              messageId = id;
              const data = (sqlite3 as any).serialize(db, "main");
              options.port.postMessage([id, undefined, data], [data.buffer]);
            }),
            Match.discriminator("0")("branch_fork", async ([, id, source, name]) => {
              messageId = id;
              await vfs.fork(source, name);
              options.port.postMessage([id, undefined, undefined]);
            }),
            Match.discriminator("0")("branch_list", async ([, id]) => {
              messageId = id;
              const branches = await vfs.listBranches();
              options.port.postMessage([id, undefined, branches]);
            }),
            Match.discriminator("0")("branch_remove", async ([, id, name]) => {
              messageId = id;
              await vfs.deleteBranch(name);
              options.port.postMessage([id, undefined, undefined]);
            }),
            // Custom: sqlite3_update_hook is per-connection. Broadcast changes
            // so clients in other tabs can refresh their queries too.
            Match.discriminator("0")("update_hook", () => {
              messageId = -1;
              updateBroadcast = new BroadcastChannel(`update_hook:${options.dbName}:${branch}`);
              // Forward updates from other workers to our client
              updateBroadcast.onmessage = (e) => {
                options.port.postMessage(["update_hook", e.data[0], e.data[1]]);
              };

              sqlite3.update_hook(
                db,
                (_op: unknown, _db: unknown, table: unknown, rowid: unknown) => {
                  if (!table) return;
                  options.port.postMessage(["update_hook", table, Number(rowid)]);
                  // Broadcast to other workers
                  updateBroadcast!.postMessage([table, Number(rowid)]);
                },
              );
            }),
            Match.orElse(async ([id, sql, params]) => {
              messageId = id;
              const results: Array<any> = [];
              let columns: Array<string> | undefined;

              for await (const stmt of sqlite3.statements(db, sql)) {
                sqlite3.bind_collection(stmt, params as any);

                while ((await sqlite3.step(stmt)) === WaSqlite.SQLITE_ROW) {
                  columns = columns ?? sqlite3.column_names(stmt);
                  const row = sqlite3.row(stmt);
                  results.push(row);
                }
              }

              options.port.postMessage([id, undefined, [columns ?? [], results]]);
            }),
          );
        } catch (e: any) {
          const message = e instanceof Error ? e.message : String(e);
          options.port.postMessage([messageId!, message, undefined]);
        }
      };

      const onMessage = (event: any) => {
        queue = queue.then(() => handleMessage(event));
      };

      options.port.addEventListener("message", onMessage);
      options.port.postMessage(["ready", undefined, undefined]);

      return Effect.sync(() => {
        options.port.removeEventListener("message", onMessage);
      });
    });
  }).pipe(Effect.scoped);
};
