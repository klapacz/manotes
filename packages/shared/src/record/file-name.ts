import type * as Model from "@manotes/model";

export function fromUpload(opts: { readonly filename: string; readonly recordId: Model.RecordId }) {
  const filename = opts.filename;

  if (!filename) return { title: opts.recordId, extension: undefined };

  const dot = filename.lastIndexOf(".");

  if (dot <= 0 || dot === filename.length - 1) return { title: filename, extension: undefined };

  return { title: filename.slice(0, dot), extension: filename.slice(dot + 1) };
}

export function forDownload(opts: {
  readonly recordId: Model.RecordId;
  readonly title: string | null;
  readonly extension: string | undefined;
}) {
  const stem = sanitize(opts.title ?? "") || sanitize(opts.recordId) || "file";
  const extension = sanitize(opts.extension ?? "").replace(/^[.\s]+/u, "");

  return extension ? `${stem}.${extension}` : stem;
}

function sanitize(value: string) {
  return value
    .replace(/[\p{Cc}<>:"/\\|?*]/gu, "")
    .trim()
    .replace(/[.\s]+$/u, "");
}

export * as FileName from "./file-name";
