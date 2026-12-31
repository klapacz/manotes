import { Data, Effect } from "effect";
import { fileTypeFromBlob } from "file-type";

export type Preview = Data.TaggedEnum<{
  Audio: { blob: Blob };
  Image: { blob: Blob };
  Pdf: { blob: Blob };
  Video: { blob: Blob };
  DownloadOnly: { blob: Blob };
}>;

export const Preview = Data.taggedEnum<Preview>();

export const prepare = Effect.fn("ComponentsRecordFilePlayback.prepare")(function* (file: Blob) {
  const type = yield* Effect.tryPromise(() => fileTypeFromBlob(file)).pipe(
    Effect.orElseSucceed(() => undefined),
  );

  if (type) {
    const blob = file.slice(0, file.size, type.mime);

    if (type.mime.startsWith("audio/")) return Preview.Audio({ blob });

    if (type.mime.startsWith("image/")) return Preview.Image({ blob });

    if (type.mime === "application/pdf") return Preview.Pdf({ blob });

    if (type.mime.startsWith("video/")) return Preview.Video({ blob });
  }

  // Keep the download available even when the file cannot be identified.
  return Preview.DownloadOnly({ blob: file.slice(0, file.size, "application/octet-stream") });
});

export * as FilePlayback from "./file-playback";
