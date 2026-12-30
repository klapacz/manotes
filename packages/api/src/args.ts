import * as Model from "@manotes/model";
import { Schema } from "effect";
import { ListFormat, ListOpts, Record } from "./list";
import { CreateInit, CreateOp, UpdateOp } from "./operations";

export const ListArgs = Schema.Tuple([Schema.optionalKey(Schema.NullOr(ListOpts))]);

export const ListPropsArgs = Schema.Tuple([]);

export const ShowListArgs = Schema.Tuple([ListFormat, Schema.Array(Record)]);

export const DownloadFileArgs = Schema.Tuple([Model.RecordId, Schema.NonEmptyString]);

export const CreateRecordArgs = Schema.Tuple([
  CreateInit,
  Schema.optionalKey(Schema.Array(CreateOp)),
]);

export const EditRecordArgs = Schema.Tuple([Model.RecordId, Schema.Array(UpdateOp)]);
