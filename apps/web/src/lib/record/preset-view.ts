import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import * as Model from "@manotes/model";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { Data, Effect, Schema } from "effect";

const Rows = Schema.Array(Schema.Record(Schema.String, Schema.NullOr(Model.RecordId)));

const decode = Schema.decodeUnknownEffect(
  Schema.Struct({
    rows: Rows,
    groupBy: Schema.NullOr(Schema.String),
  }),
);

export class ViewError extends Data.TaggedError("PresetView.ViewError")<{ message: string }> {}

/** A view receives only the filtered records. It has no Code Mode tools. */
export const run = Effect.fn("PresetView.run")(function* (
  make: () => CodemodeSandboxBase,
  source: string,
  records: readonly RecordRepo.ViewRecord[],
) {
  const script = `${source}
    const records = JSON.parse(${JSON.stringify(JSON.stringify(records))});
    return {
      rows: transform(records).map(record => render(record)),
      groupBy: typeof groupBy === "undefined" ? null : groupBy,
    };`;

  const result = yield* Effect.acquireUseRelease(
    Effect.sync(make),
    (sandbox) => Effect.tryPromise((signal) => sandbox.execute(script, { signal })),
    (sandbox) => Effect.promise(() => sandbox.close()),
  );

  if (!result.ok) return yield* new ViewError({ message: result.error.message });

  const { rows, groupBy } = yield* decode(result.value);
  const columns = Object.keys(rows[0] ?? {});

  if (groupBy !== null && rows.length && !columns.includes(groupBy)) {
    return yield* new ViewError({ message: `Unknown group column: ${groupBy}` });
  }

  const groups = Map.groupBy(rows, (row) => (groupBy === null ? null : (row[groupBy] ?? null)));

  return { groups, groupBy, columns: columns.filter((name) => name !== groupBy) };
});

export * as PresetView from "./preset-view";
