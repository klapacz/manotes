import type * as Model from "@manotes/model";
import type * as Args from "./args";
import type * as List from "./list";

export type Methods = {
  readonly list: (...args: typeof Args.ListArgs.Encoded) => Promise<readonly List.Record[]>;
  readonly listProps: (
    ...args: typeof Args.ListPropsArgs.Encoded
  ) => Promise<readonly Model.PropDef[]>;
  readonly showList: (...args: typeof Args.ShowListArgs.Encoded) => Promise<void>;
  readonly recordRef: (...args: typeof Args.RecordRefArgs.Encoded) => string;
  readonly streamRef: (...args: typeof Args.StreamRefArgs.Encoded) => string;
  readonly downloadFile: (...args: typeof Args.DownloadFileArgs.Encoded) => Promise<void>;
  readonly createRecord: (...args: typeof Args.CreateRecordArgs.Encoded) => Promise<Model.RecordId>;
  readonly editRecord: (...args: typeof Args.EditRecordArgs.Encoded) => Promise<void>;
};
