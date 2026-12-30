import { Effect } from "effect";
import { fileTypeFromBlob } from "file-type";

export const prepare = Effect.fn("ComponentsRecordFilePlayback.prepare")(function* (file: Blob) {
  const type = yield* Effect.tryPromise(() => fileTypeFromBlob(file)).pipe(
    Effect.orElseSucceed(() => undefined),
  );

  // Keep the download available even when the file cannot be identified.
  const mime = type && canPreview(type.mime) ? type.mime : "application/octet-stream";

  return file.slice(0, file.size, mime);
});

export function canPreview(mime: string) {
  // file-type also reports audio-only WebM recordings as video/webm.
  return mime.startsWith("audio/") || mime === "video/webm";
}

export * as FilePlayback from "./file-playback";
