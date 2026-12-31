import * as Api from "@manotes/api";
import * as Model from "@manotes/model";
import { Data, Effect, Schema } from "effect";
import { nanoid } from "nanoid";

export type StreamSort = typeof Api.StreamRefOptions.Type.sort;

export type StreamView = typeof Api.StreamRefOptions.Type.view;

export const StreamSettings = Schema.Struct({
  ...Api.StreamRefOptions.fields,
  filter: Model.Filter.pipe(Schema.withDecodingDefault(Effect.sync((): Model.Filter => []))),
});

export type StreamSettings = typeof StreamSettings.Type;

export const Id = Schema.NonEmptyString.pipe(Schema.brand("PaneId"));

export type Id = typeof Id.Type;

const PaneId = Id.pipe(Schema.withDecodingDefaultKey(Effect.sync(makeId)));

export const Source = Schema.TaggedUnion({
  client: { id: Model.RecordId },
  prop: { id: Model.RecordId },
  rule: { id: Model.RecordId },
  preset: { id: Model.RecordId },
});

export const SystemId = Schema.Literals([
  "documents",
  "files",
  "properties",
  "rules",
  "presets",
  "clients",
]);

export const Stream = Schema.TaggedUnion({
  preset: { id: Model.RecordId },
  system: { id: SystemId },
  stream: {},
});

export type Stream = typeof Stream.Type;

export const independent = Stream.cases.stream.make({});

export const Pane = Schema.TaggedUnion({
  branches: { paneId: PaneId },
  branchReview: { paneId: PaneId, clientId: Model.RecordId },
  recordings: { paneId: PaneId },
  record: {
    paneId: PaneId,
    id: Model.RecordId,
  },
  revisions: {
    paneId: PaneId,
    id: Model.RecordId,
  },
  stream: {
    paneId: PaneId,
    ...StreamSettings.fields,
    stream: Stream.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(independent)),
      Schema.withConstructorDefault(Effect.succeed(independent)),
    ),
    source: Schema.optional(Source),
  },
});

export type Pane = typeof Pane.Type;

export type PaneInput = typeof Pane.Encoded;

export type PaneStream = typeof Pane.cases.stream.Type;

export type PaneRecord = typeof Pane.cases.record.Type;

export type PaneRevisions = typeof Pane.cases.revisions.Type;

export type PaneRecordings = typeof Pane.cases.recordings.Type;

export const make = Data.taggedEnum<PaneInput>();

function makeId(): Id {
  return Id.make(nanoid());
}

export * as PaneSchema from "./pane.schema";
