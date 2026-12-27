import { Array, Effect, identity, Pipeable, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import type { Query } from "effect-qb";
import type * as Sqlite from "effect-qb/sqlite";
import { DBUsedTables } from "./db.used-tables";

export type ReadResult<
  A,
  E = Sqlite.Executor.RowDecodeError | Sqlite.Errors.SqliteReadQueryError,
  R = never,
> = {
  readonly exec: Effect.Effect<A, E, R>;
  readonly stream: Stream.Stream<A, E, R>;
};

type Execute = Sqlite.Executor.QueryExecutor["execute"];

type ReadContext = {
  readonly name: string;
  readonly query: Execute;
  readonly sql: SqlClient.SqlClient;
};

class Read<A, E, R> extends Pipeable.Class {
  constructor(
    readonly plan: Query.Plan.Any,
    readonly run: (query: Execute) => Effect.Effect<A, E, R>,
  ) {
    super();
  }

  build(context: ReadContext) {
    return this.buildWithStream(context, identity);
  }

  buildWithStream<B, E2, R2>(
    context: ReadContext,
    transform: (stream: Stream.Stream<A, E, R>) => Stream.Stream<B, E2, R2>,
  ) {
    const query = this.run(context.query);

    const stream = Stream.suspend(() => {
      return context.sql.reactive(DBUsedTables.usedTables(this.plan), query);
    });

    return {
      exec: query.pipe(Effect.withSpan(`${context.name}.exec`)),
      stream: stream.pipe(transform, Stream.withSpan(`${context.name}.stream`)),
    };
  }
}

export function makeRead(context: ReadContext) {
  return <Args extends ReadonlyArray<unknown>, Result>(
    define: (...args: Args) => { build(context: ReadContext): Result },
  ) => {
    return (...args: Args) => define(...args).build(context);
  };
}

type ReadPlan<P extends Query.Plan.Any> =
  Exclude<Query.CapabilitiesOfPlan<P>, "read"> extends never
    ? Query.DialectCompatiblePlan<P, "sqlite">
    : never;

export function query<P extends Query.Plan.Any>(plan: ReadPlan<P>) {
  return new Read(plan, (execute) => execute<P>(plan));
}

export function find<P extends Query.Plan.Any>(plan: ReadPlan<P>) {
  return query<P>(plan).pipe(map(Array.head));
}

export function map<A, B>(f: (value: A) => B) {
  return <E, R>(read: Read<A, E, R>) => {
    return new Read(read.plan, (query) => Effect.map(read.run(query), f));
  };
}

/** The stream watches tables in the original plan. Additional reads here do not add dependencies. */
export function flatMap<A, B, E2, R2>(f: (value: A) => Effect.Effect<B, E2, R2>) {
  return <E, R>(read: Read<A, E, R>) => {
    return new Read(read.plan, (query) => Effect.flatMap(read.run(query), f));
  };
}

/** Final step. The stream can now emit a different type from exec. */
export function stream<A, E, R, B, E2, R2>(
  transform: (stream: Stream.Stream<A, E, R>) => Stream.Stream<B, E2, R2>,
) {
  return (read: Read<A, E, R>) => ({
    build(context: ReadContext) {
      return read.buildWithStream(context, transform);
    },
  });
}

/** Apply a service's projection to both results of a repository read. */
export function mapResult<A, B>(f: (value: A) => B) {
  return <E, R>(read: ReadResult<A, E, R>) => ({
    exec: read.exec.pipe(Effect.map(f)),
    stream: read.stream.pipe(Stream.map(f)),
  });
}

export * as EffectDB from "./effect-db";
