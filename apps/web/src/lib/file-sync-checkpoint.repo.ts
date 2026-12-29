import { DB } from "@manotes/shared/db.service";
import { EffectDB } from "@manotes/shared/effect-db";
import { Context, Effect, Layer, Option } from "effect";
import { Query } from "effect-qb";
import * as Sqlite from "effect-qb/sqlite";
import { Tables } from "./db.tables";

const CHECKPOINT_ROW_ID = 1;

export class Service extends Context.Service<Service>()("FileSyncCheckpointRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;
    const checkpoint = Tables.fileSyncCheckpoint;

    const get = db.read("FileSyncCheckpointRepo.get")(() => {
      return Query.select({ lastDownloadedLocalSeq: checkpoint.lastDownloadedLocalSeq }).pipe(
        Query.from(checkpoint),
        Query.where(Query.eq(checkpoint.id, CHECKPOINT_ROW_ID)),
        EffectDB.find,
        EffectDB.map(
          Option.match({ onNone: () => 0, onSome: (row) => row.lastDownloadedLocalSeq }),
        ),
      );
    });

    const advance = Effect.fn("FileSyncCheckpointRepo.advance")(function* (
      lastDownloadedLocalSeq: number,
    ) {
      yield* db.execute(
        Query.insert(checkpoint, { id: CHECKPOINT_ROW_ID, lastDownloadedLocalSeq }).pipe(
          Sqlite.Query.onConflict("id", {
            update: { lastDownloadedLocalSeq },
            where: Query.lt(checkpoint.lastDownloadedLocalSeq, lastDownloadedLocalSeq),
          }),
        ),
      );
    });

    return { get, advance };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DB.Service.layer));
}

export * as FileSyncCheckpointRepo from "./file-sync-checkpoint.repo";
