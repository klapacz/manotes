import type * as Model from "@manotes/model";
import { Context as C, type Effect } from "effect";
import type { FilePublishFailed } from "./machine/errors";

export class Context extends C.Service<
  Context,
  {
    readonly graphId: string;
    readonly graphKey: Uint8Array;
    readonly origin?: string;
    readonly publishFile: (recordId: Model.RecordId) => Effect.Effect<void, FilePublishFailed>;
  }
>()("GraphSync.Context") {}

export * as GraphSyncContext from "./context";
