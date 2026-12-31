import * as Model from "@manotes/model";
import { Effect, Schema } from "effect";
import { ListFormat, ListOpts, Record } from "./list";
import { CreateInit, CreateOp, UpdateOp } from "./operations";

export const ListArgs = Schema.Tuple([Schema.optional(Schema.NullOr(ListOpts))]);

export const ListPropsArgs = Schema.Tuple([]);

export const ShowListArgs = Schema.Tuple([ListFormat, Schema.Array(Record)]);

const StreamSort = Schema.Literals(["date", "updated"]).pipe(
  Schema.withDecodingDefault(Effect.sync(() => "date" as const)),
);

// Display only: snippets clamp each record to its first lines in the stream.
const StreamView = Schema.Literals(["full", "snippets"]).pipe(
  Schema.withDecodingDefault(Effect.sync(() => "full" as const)),
  Schema.withConstructorDefault(Effect.succeed("full" as const)),
);

export const StreamRefOptions = Schema.Struct({
  filter: Model.Filter,
  sort: StreamSort,
  view: StreamView,
});

export const RecordRefArgs = Schema.Tuple([Model.RecordId]);

export const StreamRefArgs = Schema.Tuple([StreamRefOptions]);

export const DownloadFileArgs = Schema.Tuple([Model.RecordId, Schema.NonEmptyString]);

export const CreateRecordArgs = Schema.Tuple([
  CreateInit,
  Schema.optionalKey(Schema.Array(CreateOp)),
]);

export const EditRecordArgs = Schema.Tuple([Model.RecordId, Schema.Array(UpdateOp)]);
