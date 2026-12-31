import { jsonFromNode } from "prosekit/core";
import * as Model from "@manotes/model";
import { expect, it } from "vite-plus/test";
import { EditDocument } from "../edit-document";
import { ProsemirrorMaterializer } from "../prosemirror-materializer.utils";
import { MdParse } from "../prosemirror/md/parse";
import { FileName } from "./file-name";

const recordId = Model.RecordId.make("take-1");

it("uses the current plain-text H1 and extension after edits", () => {
  const doc = MdParse.parse("Intro\n\n# First **take**\n\n# Other");
  const title = ProsemirrorMaterializer.findFirstH1Text(jsonFromNode(doc));
  expect(FileName.forDownload({ recordId, title, extension: "wav" })).toBe("First take.wav");

  const renamed = EditDocument.apply(doc, [
    { kind: "body.replace", text: "First **take**", with: "Final   *mix*" },
  ]);

  const editedTitle = ProsemirrorMaterializer.findFirstH1Text(jsonFromNode(renamed));
  expect(FileName.forDownload({ recordId, title: editedTitle, extension: ".mp3" })).toBe(
    "Final mix.mp3",
  );
  expect(FileName.forDownload({ recordId, title: editedTitle, extension: undefined })).toBe(
    "Final mix",
  );
});

it.each([
  ["Only notes", "wav", "take-1.wav"],
  ["# [Link](manotes://record/other)\n\n# Later", "wav", "take-1.wav"],
  ["> # Take [Link](manotes://record/other) 2", "wav", "Take 2.wav"],
  ["# ...", undefined, "take-1"],
  ["# /:*?|", "...", "take-1"],
  ["# Take/2: demo?", "w/a:v", "Take2 demo.wav"],
  ["# .env", "", ".env"],
  ["# Żółć.v2", "  .WAV  ", "Żółć.v2.WAV"],
] as const)("makes a safe download name from %s", (markdown, extension, expected) => {
  const title = ProsemirrorMaterializer.findFirstH1Text(jsonFromNode(MdParse.parse(markdown)));
  expect(FileName.forDownload({ recordId, title, extension })).toBe(expected);
});
