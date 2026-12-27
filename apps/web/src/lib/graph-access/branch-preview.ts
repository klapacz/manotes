import { ClientBranch } from "@manotes/shared/client-branch.service";
import { Materializer } from "@manotes/shared/materializer.service";
import type { RecordSchema } from "@manotes/shared/record.schema";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlLive } from "../db/sql-live";
import { RtBindings } from "../rt-bindings";
import { BranchLayer } from "./branch-layer";

export const open = Effect.fn("BranchPreview.open")(function* (clientId: RecordSchema.Id) {
  const scope = yield* Scope.fork(yield* Effect.scope);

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

  // Copy main first. The projection can catch up to the reviewed heads, but cannot rewind.
  const sql = yield* SqlLive.forkScoped();
  const preview = yield* branches.preview(clientId);

  if (Option.isNone(preview.review)) return { review: Option.none(), dirty: preview.dirty };

  const review = preview.review.value;
  const scope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;

  const layer = BranchLayer.makePreview(review.layer).pipe(
    Layer.provideMerge(sql),
    Layer.provideMerge(Layer.succeed(SecureRandom.SecureRandom, random)),
  );

  // Optional services must not inherit main's writer.
  const services = yield* Layer.buildWithScope(layer, scope).pipe(
    Effect.setContext(Context.empty()),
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
