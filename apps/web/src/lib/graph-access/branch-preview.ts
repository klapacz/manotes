import { ClientBranch } from "@manotes/shared/client-branch.service";
import { DB } from "@manotes/shared/db.service";
import { Materializer } from "@manotes/shared/materializer.service";
import type { RecordSchema } from "@manotes/shared/record.schema";
import { SqliteWasmClient } from "@manotes/sql-sqlite-wasm/sqlite-client";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import { branchSqlLayer, forkMain } from "../db/sql-live";
import { RtBindings } from "../rt-bindings";
import { BranchLayer } from "./branch-layer";

export const open = Effect.fn("BranchPreview.open")(function* (clientId: RecordSchema.Id) {
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");

  return yield* load(clientId).pipe(
    Scope.provide(scope),
    Effect.onExit((exit) => {
      if (Exit.isSuccess(exit) && Option.isSome(exit.value.review)) return Effect.void;

      return Scope.close(scope, exit);
    }),
  );
});

const load = Effect.fnUntraced(function* (clientId: RecordSchema.Id) {
  const branches = yield* ClientBranch.Service;
  const sqlite = yield* SqliteWasmClient.SqliteClient;

  // Copy main first. The projection can catch up to the reviewed heads, but cannot rewind.
  const name = yield* Effect.acquireRelease(forkMain(sqlite), (name) => {
    return sqlite.branch.remove(name).pipe(
      Effect.catchCause((cause) => {
        return Effect.logWarning(`Failed to remove preview ${name}`, cause);
      }),
    );
  });

  const preview = yield* branches.preview(clientId);

  if (Option.isNone(preview.review)) return { review: Option.none(), dirty: preview.dirty };

  const review = preview.review.value;
  const random = yield* SecureRandom.SecureRandom;

  const layer = BranchLayer.makePreview(review.layer).pipe(
    Layer.provideMerge(branchSqlLayer(name)),
    Layer.provideMerge(Layer.succeed(SecureRandom.SecureRandom, random)),
  );

  // Build with only the database config so optional services cannot inherit main's writer.
  const config = yield* DB.Config;
  const scope = yield* Effect.scope;

  const services = yield* Layer.buildWithScope(layer, scope).pipe(
    Effect.setContext(Context.make(DB.Config, config)),
  );

  const materializer = Context.get(services, Materializer.Service);
  yield* materializer.catchUp();

  const rt = RtBindings.fromContext<BranchLayer.Services>(services);

  return {
    review: Option.some({ changes: review.changes, merge: review.merge, rt }),
    dirty: preview.dirty,
  };
});

export * as BranchPreview from "./branch-preview";
