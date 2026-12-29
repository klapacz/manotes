import { Bytes, Effect } from "effect";

// Reserved for files that were unavailable on the device exporting the backup.
export const missing = new TextEncoder().encode("manotes:missing-file");

export const isMissing = Effect.fn("FileContent.isMissing")(function* (file: Blob) {
  if (file.size !== missing.byteLength) return false;

  const bytes = yield* Effect.tryPromise(() => file.arrayBuffer());

  return Bytes.Equivalence(new Uint8Array(bytes), missing);
});

export * as FileContent from "./file-content";
