/**
 * Adapted from Effect's `packages/sql/sqlite-wasm/src/SqliteClient.ts`; the
 * copied revision was not recorded. Local changes add the worker configuration
 * handshake, fail acquisition on startup errors before the connection ref exists,
 * wire cooperative OPFS update notifications, and add a module self export.
 */
/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- Preserve the copied Effect client's dynamic worker protocol and casts. */

/**
 * @since 1.0.0
 */
import { Reactivity } from "effect/reactivity";
import { SqlClient, Statement } from "effect/sql";
import type { Connection } from "effect/sql/SqlConnection";
import { classifySqliteError, SqlError } from "effect/sql/SqlError";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Semaphore,
  Context,
  Scope,
  ScopedRef,
  Stream,
} from "effect";
import { identity } from "effect/Function";
import type { OpfsWorkerMessage } from "./internal/opfs-worker";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

const classifyError = (cause: unknown, message: string, operation: string) => {
  return classifySqliteError(cause, { message, operation });
};

/**
 * @category type ids
 * @since 1.0.0
 */
export const TypeId = "~@effect/sql-sqlite-wasm/SqliteClient";

/**
 * @category type ids
 * @since 1.0.0
 */
export type TypeId = "~@effect/sql-sqlite-wasm/SqliteClient";

/**
 * @category models
 * @since 1.0.0
 */
export interface SqliteClient extends SqlClient.SqlClient {
  readonly [TypeId]: TypeId;
  readonly config: SqliteClientConfig;
  readonly export: Effect.Effect<Uint8Array, SqlError>;
  readonly import: (data: Uint8Array) => Effect.Effect<void, SqlError>;
  readonly branch: {
    readonly fork: (source: string, name: string) => Effect.Effect<void, SqlError>;
    readonly list: Effect.Effect<ReadonlyArray<string>, SqlError>;
    readonly remove: (name: string) => Effect.Effect<void, SqlError>;
  };

  /** Not supported in sqlite */
  readonly updateValues: never;
}

/**
 * @category tags
 * @since 1.0.0
 */
export const SqliteClient = Context.Service<SqliteClient>("@effect/sql-sqlite-wasm/SqliteClient");

/**
 * @category models
 * @since 1.0.0
 */
export interface SqliteClientConfig {
  readonly worker: Effect.Effect<Worker | SharedWorker | MessagePort, never, Scope.Scope>;
  /** Message posted to the worker immediately after creation, before waiting
   *  for the "ready" handshake. Use this to send configuration (e.g. dbName)
   *  that the worker needs before it can initialize. */
  readonly initMessage?: unknown;
  readonly installReactivityHooks?: boolean;
  readonly spanAttributes?: Record<string, unknown>;
  readonly transformResultNames?: (str: string) => string;
  readonly transformQueryNames?: (str: string) => string;
}

interface SqliteConnection extends Connection {
  readonly export: Effect.Effect<Uint8Array, SqlError>;
  readonly import: (data: Uint8Array) => Effect.Effect<void, SqlError>;
  readonly branch: {
    readonly fork: (source: string, name: string) => Effect.Effect<void, SqlError>;
    readonly list: Effect.Effect<ReadonlyArray<string>, SqlError>;
    readonly remove: (name: string) => Effect.Effect<void, SqlError>;
  };
}

/**
 * @category constructor
 * @since 1.0.0
 */
export const make = (
  options: SqliteClientConfig,
): Effect.Effect<SqliteClient, SqlError, Scope.Scope | Reactivity.Reactivity> => {
  return Effect.gen(function* () {
    const reactivity = yield* Reactivity.Reactivity;
    const compiler = Statement.makeCompilerSqlite(options.transformQueryNames);

    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined;

    const pending = new Map<number, (effect: Exit.Exit<any, SqlError>) => void>();
    // Custom: the first worker must finish starting before its ScopedRef exists.
    let connectionRef: ScopedRef.ScopedRef<SqliteConnection> | undefined;

    const makeConnection = Effect.gen(function* () {
      let currentId = 0;
      let ready = false;
      const scope = yield* Effect.scope;
      const readyDeferred = yield* Deferred.make<void, SqlError>();

      const worker = yield* options.worker;
      const port = "port" in worker ? worker.port : worker;

      const postMessage = (message: OpfsWorkerMessage, transferables?: ReadonlyArray<any>) => {
        return port.postMessage(message, transferables as any);
      };

      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => postMessage(["close"])),
      );

      const onMessage = (event: any) => {
        const [id, error, results] = event.data;

        if (id === "ready") {
          ready = true;
          Deferred.doneUnsafe(readyDeferred, Exit.void);

          return;
        } else if (id === "update_hook") {
          reactivity.invalidateUnsafe({ [error]: [results] });

          return;
        } else {
          const resume = pending.get(id);

          if (!resume) return;
          pending.delete(id);

          if (error) {
            resume(
              Exit.fail(
                new SqlError({
                  reason: classifyError(error as string, "Failed to execute statement", "execute"),
                }),
              ),
            );
          } else {
            resume(Exit.succeed(results));
          }
        }
      };

      port.addEventListener("message", onMessage);

      function onError(event: Event) {
        if (!ready) {
          const cause =
            event instanceof ErrorEvent ? (event.error ?? event.message) : "Worker error event";

          Deferred.doneUnsafe(
            readyDeferred,
            Exit.fail(
              new SqlError({
                reason: classifyError(cause, "Worker failed to initialize", "connect"),
              }),
            ),
          );

          return;
        }

        if (connectionRef) Effect.runFork(ScopedRef.set(connectionRef, makeConnection));
      }

      if ("onerror" in worker) worker.addEventListener("error", onError);

      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          worker.removeEventListener("message", onMessage);
          worker.removeEventListener("error", onError);
        }),
      );

      if (options.initMessage !== undefined) port.postMessage(options.initMessage);

      yield* Deferred.await(readyDeferred);

      if (options.installReactivityHooks) postMessage(["update_hook"]);

      const send = (id: number, message: OpfsWorkerMessage, transferables?: ReadonlyArray<any>) => {
        return Effect.callback<any, SqlError>((resume) => {
          pending.set(id, resume);
          postMessage(message, transferables);
        });
      };

      const run = (
        sql: string,
        params: ReadonlyArray<unknown> = [],
        rowMode: "object" | "array" = "object",
      ): Effect.Effect<Array<any>, SqlError, never> => {
        const rows = Effect.withFiber<[Array<string>, Array<any>], SqlError>((fiber) => {
          const id = currentId++;

          return send(id, [id, sql, params], fiber.getRef(Transferables));
        });

        return rowMode === "object"
          ? Effect.map(rows, extractObject)
          : Effect.map(rows, extractRows);
      };

      return identity<SqliteConnection>({
        execute(sql, params, transformRows) {
          return transformRows ? Effect.map(run(sql, params), transformRows) : run(sql, params);
        },
        executeRaw(sql, params) {
          return run(sql, params);
        },
        executeValues(sql, params) {
          return run(sql, params, "array");
        },
        executeUnprepared(sql, params, transformRows) {
          return this.execute(sql, params, transformRows);
        },
        executeValuesUnprepared(sql, params) {
          return run(sql, params, "array");
        },
        executeStream() {
          return Stream.die("executeStream not implemented");
        },
        export: Effect.suspend(() => {
          const id = currentId++;

          return send(id, ["export", id]);
        }),
        import(data) {
          return Effect.suspend(() => {
            const id = currentId++;

            return send(id, ["import", id, data], [data.buffer]);
          });
        },
        branch: {
          fork(source, name) {
            return Effect.suspend(() => {
              const id = currentId++;

              return send(id, ["branch_fork", id, source, name]);
            });
          },
          list: Effect.suspend(() => {
            const id = currentId++;

            return send(id, ["branch_list", id]);
          }),
          remove(name) {
            return Effect.suspend(() => {
              const id = currentId++;

              return send(id, ["branch_remove", id, name]);
            });
          },
        },
      });
    });

    const ref = yield* ScopedRef.fromAcquire(makeConnection);
    connectionRef = ref;

    const semaphore = yield* Semaphore.make(1);
    const acquirer = semaphore.withPermits(1)(ScopedRef.get(ref));

    const transactionAcquirer = Effect.uninterruptibleMask(
      Effect.fnUntraced(function* (restore) {
        const fiber = Fiber.getCurrent()!;
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        yield* restore(semaphore.take(1));
        yield* Scope.addFinalizer(scope, semaphore.release(1));

        return yield* ScopedRef.get(ref);
      }),
    );

    return Object.assign(
      (yield* SqlClient.make({
        driver: "sqlite-wasm",
        acquirer,
        compiler,
        transactionAcquirer,
        spanAttributes: [
          ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
          [ATTR_DB_SYSTEM_NAME, "sqlite"],
        ],
        transformRows,
      })) as SqliteClient,
      {
        [TypeId]: TypeId as TypeId,
        config: options,
        export: Effect.flatMap(acquirer, (connection) => connection.export),
        import(data: Uint8Array) {
          return Effect.flatMap(acquirer, (connection) => connection.import(data));
        },
        branch: {
          fork(source: string, name: string) {
            return Effect.flatMap(acquirer, (connection) => connection.branch.fork(source, name));
          },
          list: Effect.flatMap(acquirer, (connection) => connection.branch.list),
          remove(name: string) {
            return Effect.flatMap(acquirer, (connection) => connection.branch.remove(name));
          },
        },
      },
    );
  });
};

function rowToObject(columns: Array<string>, row: Array<any>) {
  const obj: Record<string, any> = {};

  for (let i = 0; i < columns.length; i++) {
    obj[columns[i]!] = row[i];
  }

  return obj;
}

const extractObject = (rows: [Array<string>, Array<any>]) => {
  return rows[1].map((row) => rowToObject(rows[0], row));
};

const extractRows = (rows: [Array<string>, Array<any>]) => rows[1];

/**
 * @category tranferables
 * @since 1.0.0
 */
export const Transferables = Context.Reference<ReadonlyArray<Transferable>>(
  "@effect/sql-sqlite-wasm/currentTransferables",
  { defaultValue: () => [] },
);

/**
 * @category tranferables
 * @since 1.0.0
 */
export const withTransferables = (transferables: ReadonlyArray<Transferable>) => {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    return Effect.provideService(effect, Transferables, transferables);
  };
};

/**
 * @category layers
 * @since 1.0.0
 */
export const layer = (
  config: SqliteClientConfig,
): Layer.Layer<SqliteClient | SqlClient.SqlClient, SqlError> => {
  return Layer.effectContext(
    Effect.map(make(config), (client) => {
      return Context.make(SqliteClient, client).pipe(Context.add(SqlClient.SqlClient, client));
    }),
  ).pipe(Layer.provide(Reactivity.layer));
};

export * as SqliteWasmClient from "./sqlite-client";
