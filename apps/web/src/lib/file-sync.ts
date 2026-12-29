import type * as Model from "@manotes/model";
import { GraphSyncConfiguration } from "@manotes/shared/graph-sync/config";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { Effect, Option, Schedule, Stream } from "effect";
import { FileSyncCheckpointRepo } from "./file-sync-checkpoint.repo";
import { FileTransfer } from "./file-transfer";
import { RecordFiles } from "./record-files";

// SQLite update hooks can fire before commit. Refresh idle subscriptions in case
// another tab missed the last write.
const IDLE_REFRESH = "30 seconds";

const retry = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]);

export const start = Effect.fn("FileSync.start")((config: FileTransfer.Cloud) => {
  return downloadNext(config).pipe(
    Effect.tapError((error) => Effect.logWarning("File sync will retry", error)),
    Effect.retry(retry),
    Effect.forever,
  );
});

const downloadNext = Effect.fn("FileSync.downloadNext")(function* (config: FileTransfer.Cloud) {
  const ops = yield* OpRepo.Service;
  const checkpoint = yield* FileSyncCheckpointRepo.Service;
  const afterLocalSeq = yield* checkpoint.get().exec;

  const next = yield* ops
    .find({ filter: { tag: "upload", afterLocalSeq }, limit: 1 })
    .stream.pipe(
      Stream.flatMap(Stream.fromIterable),
      Stream.filter(OplogTables.Op.guards.upload),
      Stream.timeout(IDLE_REFRESH),
      Stream.runHead,
    );

  if (Option.isNone(next)) return;

  yield* download({ config, recordId: next.value.recordId });
  yield* checkpoint.advance(next.value.localSeq);
});

export const download = Effect.fn("FileSync.download")(function* (input: FileTransfer.RemoteFile) {
  const existing = yield* RecordFiles.cached(input.recordId);

  if (Option.isSome(existing)) return;

  const bytes = yield* FileTransfer.get(input).pipe(Effect.timeout("5 minutes"));
  const file = new Blob([new Uint8Array(bytes)]);

  yield* RecordFiles.save({ recordId: input.recordId, file });
});

export const publish = Effect.fn("FileSync.publish")(function* (input: FileTransfer.RemoteFile) {
  const bytes = yield* RecordFiles.readBytes(input.recordId);

  yield* FileTransfer.put({ config: input.config, recordId: input.recordId, bytes });
});

export const waitForLocalFile = Effect.fn("FileSync.waitForLocalFile")(function* (
  recordId: Model.RecordId,
) {
  const config = yield* GraphSyncConfiguration.Config;

  if (config.mode === "local") return yield* RecordFiles.read(recordId);

  const cached = yield* RecordFiles.cached(recordId);

  if (Option.isSome(cached)) return cached.value;

  // Branch previews also receive download notifications from the main projection.
  const checkpoint = yield* FileSyncCheckpointRepo.Service;

  // The initial query covers a download that finished during the first read.
  const file = yield* checkpoint.get().stream.pipe(
    Stream.timeout(IDLE_REFRESH),
    Stream.forever,
    Stream.mapEffect(() => RecordFiles.cached(recordId)),
    Stream.filter(Option.isSome),
    Stream.map((file) => file.value),
    Stream.runHead,
  );

  return yield* Effect.fromOption(file, () => new RecordFiles.MissingFile({ recordId }));
});

export * as FileSync from "./file-sync";
