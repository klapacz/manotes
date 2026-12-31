import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import * as Model from "@manotes/model";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { Data, Effect, Schema } from "effect";

const Rows = Schema.Array(Schema.Record(Schema.String, Schema.NullOr(Model.RecordId)));

const decode = Schema.decodeUnknownEffect(Rows);

export class ViewError extends Data.TaggedError("PresetView.ViewError")<{ message: string }> {}

/** A view receives only the filtered records. It has no Code Mode tools. */
export const run = Effect.fn("PresetView.run")(function* (
  make: () => CodemodeSandboxBase,
  source: string,
  records: readonly RecordRepo.ViewRecord[],
) {
  const script = `${source}
    const records = JSON.parse(${JSON.stringify(JSON.stringify(records))});
    return transform(records).map(record => render(record));`;

  const result = yield* Effect.acquireUseRelease(
    Effect.sync(make),
    (sandbox) => Effect.tryPromise((signal) => sandbox.execute(script, { signal })),
    (sandbox) => Effect.promise(() => sandbox.close()),
  );

  if (!result.ok) return yield* new ViewError({ message: result.error.message });

  return yield* decode(result.value);
});

export * as PresetView from "./preset-view";
