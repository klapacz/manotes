import { Data, Effect, Option, Result, Stream, Types } from "effect";
import { KeyStore } from "../key-store/service";
import { LocalRegistry } from "../local-registry";
import { SessionService } from "../session/service";
import { SessionApiContract } from "@manotes/shared/session/api";

export type Resolution = Data.TaggedEnum<{
  Missing: {};
  Local: { record: LocalRegistry.Schema.LocalRecord };
  CloudLocked: { record: LocalRegistry.Schema.CloudRecord };
  CloudUnlocked: {
    record: LocalRegistry.Schema.CloudRecord;
    graphKey: Uint8Array;
  };
}>;

export type ResolutionReady = Types.ExtractTag<Resolution, "CloudUnlocked" | "Local">;

export const Resolution = Data.taggedEnum<Resolution>();

export const find = Effect.fn("GraphAccessResolution.find")(function* (localGraphId: string) {
  const sessionService = yield* SessionService.Service;
  const session = yield* sessionService.find;

  return yield* resolve(LocalRegistry.Repo.findGraph({ localGraphId }), { session });
});

export const findReactive = (localGraphId: string) => {
  return findReactiveWith(localGraphId, (read) => read);
};

export const findReactiveWith = <A, E, R>(
  localGraphId: string,
  run: (read: ReturnType<typeof resolve>) => Effect.Effect<A, E, R>,
) => {
  return Stream.unwrap(
    Effect.gen(function* () {
      const keyStore = yield* KeyStore.Service;
      const sessionService = yield* SessionService.Service;

      return Stream.zipLatest(sessionService.stream.find, keyStore.memory).pipe(
        Stream.switchMap(([session, keys]) => {
          return LocalRegistry.Repo.findGraphReactive(localGraphId, (query) => {
            return run(resolve(query, { session, keys }));
          });
        }),
      );
    }),
  );
};

const resolve = Effect.fn("GraphAccessResolution.resolve")(function* (
  query: ReturnType<typeof LocalRegistry.Repo.findGraph>,
  { session, keys }: { session: Option.Option<SessionApiContract.Session>; keys?: KeyStore.Memory },
) {
  const keyStore = yield* KeyStore.Service;
  const recordOption = yield* query;

  return yield* Result.match(resolveWithoutKeyLookup(recordOption, session), {
    onSuccess: Effect.succeed,
    onFailure: (record) => {
      return keyStore.get(record.graphKeyEnvelope, keys).pipe(
        Effect.map(
          Option.match({
            onNone: () => Resolution.CloudLocked({ record }),
            onSome: (graphKey) => Resolution.CloudUnlocked({ record, graphKey }),
          }),
        ),
      );
    },
  });
});

type ResolveWithoutKeyLookupResult = Result.Result<
  Types.ExtractTag<Resolution, "Missing" | "Local">,
  LocalRegistry.Schema.CloudRecord
>;

// Resolve states that do not need any key-store lookup first.
// Missing, deleting, and local graphs are final here. Only active cloud graphs
// are returned in the failure channel so callers can continue with key lookup.
const resolveWithoutKeyLookup = (
  option: Option.Option<LocalRegistry.Schema.Record>,
  session: Option.Option<SessionApiContract.Session>,
): ResolveWithoutKeyLookupResult => {
  if (Option.isNone(option)) return Result.succeed(Resolution.Missing());
  const record = option.value;

  if (record.status === "deleting") return Result.succeed(Resolution.Missing());

  if (record.mode === "local") return Result.succeed(Resolution.Local({ record }));

  // Cloud graphs are only resolvable when the session belongs to the same account.
  if (Option.isNone(session) || record.accountId !== session.value.accountId) {
    return Result.succeed(Resolution.Missing());
  }

  return Result.fail(record);
};

export * as GraphAccessResolution from "./service";
