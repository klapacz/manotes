import { OpenAITranscriber } from "@effect-uai/openai";
import { DateTime, Effect, Option, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { nanoid } from "nanoid";
import { DB } from "@manotes/shared/db.service";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { RecordRepo } from "@manotes/shared/record.repo";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { ProsemirrorEncode } from "@manotes/shared/prosemirror/encode";
import { RecordDoc } from "@manotes/shared/record/doc";
import * as Y from "yjs";
import { AudioMemoFiles } from "./files";
import { AudioMemoRepo } from "./repo";
import type { AudioMemoIntent } from "./intent";
import { RecordSchema } from "@manotes/shared/record.schema";

export const register = Effect.fn("AudioMemoService.register")(function* (
  recording: Pick<AudioMemoRepo.Record, "path" | "recordedAt" | "mimeType" | "durationMs"> & {
    recordId: RecordSchema.Id;
    intent: AudioMemoIntent.Record;
  },
) {
  yield* AudioMemoRepo.insert({ ...recording, state: "pending" });
});

export const retry = Effect.fn("AudioMemoService.retry")(function* (path: string) {
  yield* AudioMemoRepo.update({ path, state: ["error"] }, { state: "pending" });
});

export const remove = Effect.fn("AudioMemoService.remove")(function* (path: string) {
  const { localGraphId } = yield* DB.Config;
  yield* AudioMemoFiles.remove(localGraphId, path);
  yield* AudioMemoRepo.remove(path);
});

export const transcribe = Effect.fn("AudioMemoService.transcribe")(
  function* (path: string, apiKey: Redacted.Redacted<string>) {
    const recording = yield* AudioMemoRepo.get(path);

    if (recording.state !== "pending") return;

    const transcript = yield* transcribeFile(recording, apiKey);
    yield* publish(recording, transcript);
  },
  (effect, path) => {
    return effect.pipe(
      Effect.catch(() => AudioMemoRepo.update({ path, state: ["pending"] }, { state: "error" })),
    );
  },
);

const transcribeFile = Effect.fn("AudioMemoService.transcribeFile")(
  function* ({ path, mimeType }: AudioMemoRepo.Record, apiKey: Redacted.Redacted<string>) {
    const { localGraphId } = yield* DB.Config;

    const bytes = yield* AudioMemoFiles.read(localGraphId, path).pipe(
      Effect.flatMap((file) => {
        return Effect.tryPromise(() => file.arrayBuffer().then((buffer) => new Uint8Array(buffer)));
      }),
    );

    const client = yield* OpenAITranscriber.make({ apiKey });

    const result = yield* client
      .transcribe({
        model: "gpt-transcribe",
        // eslint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- effect-uai exposes a structural MediaBytes union without a constructor.
        audio: { _tag: "bytes", bytes, mimeType },
        fileName: path,
      })
      .pipe(Effect.timeout("5 minutes"));

    if (!result.text.trim()) return yield* Effect.fail(new Error("No speech was detected."));

    return result.text;
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
);

// The transcript edit and recording completion share one transaction. No checkpoint wait
// may run inside this transaction: the materializer needs to acquire the DB itself.
const publish = Effect.fn("AudioMemoService.publish")(function* (
  { path, recordedAt, recordId, intent }: AudioMemoRepo.Record,
  transcript: string,
) {
  const db = yield* OplogDB.Service;
  const writer = yield* OpLogWriter.Service;
  const checkpoint = yield* MaterializationCheckpointRepo.Service;
  const categoryId = yield* getCategoryRecordId();

  const payload = yield* transcriptPayload({
    recordId,
    categoryId,
    transcript,
    backlink: intent.backlink,
    date: intent.date,
  });

  const localSeq = yield* db.transaction(
    Effect.gen(function* () {
      const edit = yield* writer.create({
        recordId,
        createdAt: recordedAt,
        payload,
      });

      yield* AudioMemoRepo.update({ path }, { state: "completed" });

      return edit.localSeq;
    }),
  );

  yield* checkpoint.waitUntilAtLeast(localSeq);
});

const CATEGORY_TITLE = "Audio memos";

const getCategoryRecordId = Effect.fn("AudioMemoService.getCategoryRecordId")(function* () {
  const writer = yield* OpLogWriter.Service;
  const records = yield* RecordRepo.Service;

  const category = yield* records.findIdByTitle(CATEGORY_TITLE);
  const categoryId = Option.getOrElse(category, () => ({ id: RecordSchema.Id.make(nanoid()) })).id;

  const createdAt = yield* DateTime.now;

  if (Option.isNone(category)) {
    yield* writer.create({
      recordId: categoryId,
      createdAt,
      payload: ProsemirrorEncode.encodeDocument([
        {
          type: "heading",
          attrs: { level: 1 },
          content: [{ type: "text", text: CATEGORY_TITLE }],
        },
      ]),
    });
  }

  return categoryId;
});

const transcriptPayload = Effect.fn("AudioMemoService.transcriptPayload")(
  function* ({
    recordId,
    categoryId,
    transcript,
    backlink,
    date,
  }: {
    recordId: RecordSchema.Id;
    categoryId: RecordSchema.Id;
    transcript: string;
    backlink: RecordSchema.Id | null;
    date: string;
  }) {
    const { doc } = yield* Effect.acquireRelease(
      Effect.sync(() => RecordDoc.make()),
      ({ doc }) => Effect.sync(() => doc.destroy()),
    );

    const content = transcript
      .trim()
      .split(/\n+/u)
      .map((text, index) => ({
        type: "paragraph",
        content:
          index === 0
            ? [
                ...(backlink === null || backlink === categoryId
                  ? []
                  : [
                      { type: "backlink", attrs: { id: backlink } },
                      { type: "text", text: " " },
                    ]),
                { type: "backlink", attrs: { id: categoryId } },
                { type: "text", text: ` ${text}` },
              ]
            : [{ type: "text", text }],
      }));

    yield* Effect.sync(() => ProsemirrorEncode.initializeDocument({ doc, content }));

    const attrs = yield* Attrs.Service;

    yield* attrs.setProp({
      doc,
      recordId,
      propId: BuiltinAttrs.dateId,
      value: AttrsSchema.PropVal.cases.date.make({ val: date }),
    });

    return yield* Effect.sync(() => Y.encodeStateAsUpdate(doc));
  },
  Effect.scoped,
  Effect.provide(Attrs.Service.layer),
);

export * as AudioMemoService from "./service";
