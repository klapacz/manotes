/**
 * Defines domain errors raised while running the graph sync machine.
 */
import type * as Model from "@manotes/model";
import { Data, Schema } from "effect";
import { GraphSyncMessages } from "../contract/messages";
import { GraphSyncModel } from "./model";
import type { Socket } from "effect/socket";

export class LastCommitSeqMismatchError extends Data.TaggedError(
  "GraphSyncMachineLastCommitSeqMismatchError",
)<{
  expected: number;
  actual: number;
}> {
  get message(): string {
    return `Expected local cursor ${this.expected}, got ${this.actual}`;
  }
}

export class NextCommitSeqMismatchError extends Data.TaggedError(
  "GraphSyncMachineNextCommitSeqMismatchError",
)<{
  expected: number;
  actual: number;
}> {
  get message(): string {
    return `Expected next commit sequence ${this.expected}, got ${this.actual}`;
  }
}

export class FilePublishFailed extends Data.TaggedError("GraphSync.FilePublishFailed")<{
  readonly recordId: Model.RecordId;
  readonly cause: unknown;
}> {
  override get message() {
    return `Could not publish file ${this.recordId}.`;
  }
}

export class CommittedOpConflictError extends Data.TaggedError(
  "GraphSyncMachineCommittedOpConflictError",
)<{
  opId: string;
  expectedCommitSeq: number;
  actualCommitSeq: number;
}> {
  get message(): string {
    return `Operation ${this.opId} already committed as ${this.expectedCommitSeq}, got ${this.actualCommitSeq}`;
  }
}

export class DuplicateConnectError extends Data.TaggedError(
  "GraphSyncMachineDuplicateConnectError",
)<{
  stateTag: GraphSyncModel.State["_tag"];
}> {
  get message(): string {
    return `Received Connect while ${this.stateTag}`;
  }
}

export class UnexpectedServerMessageError extends Data.TaggedError(
  "GraphSyncMachineUnexpectedServerMessageError",
)<{
  stateTag: GraphSyncModel.State["_tag"];
  messageTag: GraphSyncMessages.ServerMessage["_tag"];
}> {
  get message(): string {
    return `Received ${this.messageTag} while ${this.stateTag}`;
  }
}

export class SocketClosedError extends Data.TaggedError("GraphSyncMachineSocketClosedError")<{}> {
  get message(): string {
    return "Graph sync socket closed";
  }
}

export type RunnerQueueErrors = Socket.SocketError | Schema.SchemaError | SocketClosedError;

export * as GraphSyncMachineErrors from "./errors";
