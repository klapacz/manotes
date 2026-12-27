import { Schema } from "effect";
import { RecordId } from "./attrs";
import { ListFormat, ListOpts, Record } from "./list";
import { CreateInit, CreateOp, UpdateOp } from "./operations";

export const ListArgs = Schema.Tuple([Schema.optionalKey(Schema.NullOr(ListOpts))]);

export const ListPropsArgs = Schema.Tuple([]);

export const ShowListArgs = Schema.Tuple([ListFormat, Schema.Array(Record)]);

export const CreateRecordArgs = Schema.Tuple([CreateInit, Schema.Array(CreateOp)]);

export const EditRecordArgs = Schema.Tuple([RecordId, Schema.Array(UpdateOp)]);
