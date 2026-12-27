import { Match, Option, Predicate, Stream } from "effect";
import { AttrsSchema } from "./attrs.schema";
import { Attrs } from "./attrs.service";
import { RecordRepo } from "./record.repo";

export function watch<V extends AttrsSchema.PropVal>(opts: {
  readonly state: Attrs.ValueState<V, AttrsSchema.PropVal>;
  readonly targets: AttrsSchema.TargetFilter | undefined;
}) {
  const state = opts.state;

  if (!Predicate.isTagged(state, "Valid") || !AttrsSchema.PropVal.guards.link(state.value)) {
    return Stream.succeed<Attrs.ValueState<V, AttrsSchema.PropVal>>(state);
  }

  const value = state.value;

  return RecordRepo.Service.useSync((repo) => {
    return repo.findPreview([
      AttrsSchema.makeFilterExpr.cmp({ val: ["id", "=", value.val] }),
      ...(opts.targets ?? []),
    ]).stream;
  }).pipe(
    Stream.unwrap,
    // Keep the assignment unchanged; only its displayed validity follows the scope.
    Stream.map((record): Attrs.ValueState<V, AttrsSchema.PropVal> => {
      return Option.isSome(record) ? state : Attrs.ValueState.Invalid({ value });
    }),
  );
}

export function watchEntries(opts: {
  readonly entries: readonly Attrs.Entry[];
}): Stream.Stream<readonly Attrs.Entry[], unknown, RecordRepo.Service> {
  if (opts.entries.length === 0) return Stream.succeed([]);

  return Stream.zipLatestAll(
    ...opts.entries.map((entry) => {
      return Match.value(entry).pipe(
        Match.when({ def: { prop_type: "link" } }, ({ def, value }) => {
          return watch({ state: value, targets: def.prop_targets ?? undefined }).pipe(
            Stream.map((value) => ({ def, value }) satisfies Attrs.Entry<"link">),
          );
        }),
        Match.orElse((entry) => Stream.succeed(entry)),
      );
    }),
  );
}

export function valueState(opts: {
  readonly type: Option.Option<AttrsSchema.PropValTag>;
  readonly value: Option.Option<AttrsSchema.PropVal>;
}): Attrs.ValueState<AttrsSchema.PropVal> {
  return opts.value.pipe(
    Option.map((value) => {
      if (Option.exists(opts.type, (type) => AttrsSchema.PropVal.guards[type](value))) {
        return Attrs.ValueState.Valid({ value });
      }

      return Attrs.ValueState.Invalid({ value });
    }),
    Option.getOrElse(() => Attrs.ValueState.Unset()),
  );
}

export * as PropValidation from "./prop-validation";
