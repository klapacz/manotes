import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { FilePlayback } from "./file-playback";

it("recognizes WAV by its bytes even with a different extension and a binary size field", async () => {
  const header = new TextEncoder().encode("RIFF....WAVE");
  new DataView(header.buffer).setUint32(4, 36 + 45 * 44_100 * 2 * 3, true);
  const file = new File([header], "mix.mp3", { type: "audio/mpeg" });

  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result.type).toBe("audio/wav");
});

it("recognizes MP3 without an ID3 tag", async () => {
  const file = new Blob([new Uint8Array([0xff, 0xfb, 0x90, 0x64])]);

  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result.type).toBe("audio/mpeg");
});

it("allows audio-only WebM even when file-type reports a video container", async () => {
  const header = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]);
  const file = new Blob([header, "webm"], { type: "audio/webm" });

  const result = await Effect.runPromise(FilePlayback.prepare(file));

  expect(result.type).toBe("video/webm");
  expect(FilePlayback.canPreview(result.type)).toBe(true);
});

it.each(["text", "ID3", "%PDF-1.6"])(
  "keeps %s downloadable without audio controls",
  async (content) => {
    const file = new Blob([content], { type: "audio/wav" });

    const result = await Effect.runPromise(FilePlayback.prepare(file));

    expect(result.type).toBe("application/octet-stream");
    expect(await result.text()).toBe(content);
  },
);
