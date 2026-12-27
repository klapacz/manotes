import type * as ManotesSchema from "./schema";

export type Api = {
  readonly list: (
    ...args: typeof ManotesSchema.ListArgs.Encoded
  ) => Promise<readonly ManotesSchema.Record[]>;
  readonly listProps: (
    ...args: typeof ManotesSchema.ListPropsArgs.Encoded
  ) => Promise<readonly ManotesSchema.PropDef[]>;
  readonly showList: (...args: typeof ManotesSchema.ShowListArgs.Encoded) => Promise<void>;
  readonly createRecord: (
    ...args: typeof ManotesSchema.CreateRecordArgs.Encoded
  ) => Promise<ManotesSchema.RecordId>;
  readonly editRecord: (...args: typeof ManotesSchema.EditRecordArgs.Encoded) => Promise<void>;
};
