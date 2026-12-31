import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { FilePlayback } from "./file-playback";

it("recognizes WAV by its bytes even with a different extension and a binary size field", async () => {
  const header = new TextEncoder().encode("RIFF....WAVE");
  new DataView(header.buffer).setUint32(4, 36 + 45 * 44_100 * 2 * 3, true);
  const file = new File([header], "mix.mp3", { type: "audio/mpeg" });

  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result._tag).toBe("Audio");
  expect(result.blob.type).toBe("audio/wav");
});

it("recognizes MP3 without an ID3 tag", async () => {
  const file = new Blob([new Uint8Array([0xff, 0xfb, 0x90, 0x64])]);

  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result._tag).toBe("Audio");
  expect(result.blob.type).toBe("audio/mpeg");
});

it("allows audio-only WebM even when file-type reports a video container", async () => {
  const header = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]);
  const file = new Blob([header, "webm"], { type: "audio/webm" });

  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result.blob.type).toBe("video/webm");
  expect(result._tag).toBe("Video");
});

it.each([
  ["%PDF-1.6", "application/pdf", "Pdf"],
  ["GIF89a", "image/gif", "Image"],
  ["\u0000\u0000\u0000\u0018ftypisom", "video/mp4", "Video"],
])("previews %s by content without trusting the extension", async (content, mime, tag) => {
  const file = new File([content], "audio.wav", { type: "audio/wav" });
  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result._tag).toBe(tag);
  expect(result.blob.type).toBe(mime);
  expect(await result.blob.text()).toBe(content);
});

it.each(["text", "ID3"])("keeps %s downloadable without a preview", async (content) => {
  const file = new Blob([content], { type: "audio/wav" });

  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result._tag).toBe("DownloadOnly");
  expect(result.blob.type).toBe("application/octet-stream");
  expect(await result.blob.text()).toBe(content);
});
