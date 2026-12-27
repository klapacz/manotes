import { Data, Effect, Match, Schema, Types } from "effect";
import { GraphAccessResolution } from "./resolution/service";

export type Fingerprint = Data.TaggedEnum<{
  Local: {
    localGraphId: string;
  };
  Cloud: {
    localGraphId: string;
    graphId: string;
    wrappedGraphKeyId: string;
  };
}>;

export const Fingerprint = Data.taggedEnum<Fingerprint>();

const encodeGraphKeyId = Schema.encodeEffect(Schema.Uint8ArrayFromBase64);

export const create = Effect.fn("GraphRtFingerprint.create")(function* (
  resolution: Types.ExtractTag<GraphAccessResolution.Resolution, "CloudUnlocked" | "Local">,
) {
  const result: Fingerprint = yield* Match.value(resolution).pipe(
    Match.tagsExhaustive({
      Local: ({ record }) => {
        return Effect.succeed(
          Fingerprint.Local({
            localGraphId: record.localGraphId,
          }),
        );
      },
      CloudUnlocked: ({ record }) => {
        return Effect.gen(function* () {
          return Fingerprint.Cloud({
            localGraphId: record.localGraphId,
            graphId: record.graphId,
            wrappedGraphKeyId: yield* encodeGraphKeyId(record.graphKeyEnvelope.wrappedGraphKey),
          });
        });
      },
    }),
  );

  return result;
});

export * as GraphRtFingerprint from "./graph-rt-fingerprint";
