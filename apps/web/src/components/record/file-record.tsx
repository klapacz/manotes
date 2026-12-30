import * as Api from "@manotes/api";
import type * as Model from "@manotes/model";
import { FileName } from "@manotes/shared/record/file-name";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Effect, Option, Stream } from "effect";
import { Atom } from "effect/reactivity";
import { createMemo, Errored, Loading, onCleanup, Show } from "solid-js";
import { BranchRt, GraphRt, RecordCache } from "../../lib";
import { useAtomResource } from "../../lib/atom-solid";
import { FileContent } from "../../lib/file-content";
import { FileSync } from "../../lib/file-sync";
import { PaneNavigate } from "../../lib/record/pane.navigate";
import { RecordFiles } from "../../lib/record-files";
import { AudioPlayer } from "../audio-player";
import { DownloadIcon, UploadIcon } from "../icons";
import { Button, buttonVariants } from "../ui/button";
import { DescriptionList } from "../ui/description-list";
import { toast } from "../ui/sonner";
import { Surface } from "../ui/surface";
import { FilePlayback } from "./file-playback";
import { Focus } from "./focus";
import { RecordCreate } from "./record-create";

export function UploadButton() {
  const writable = BranchRt.useIsWritable();
  const create = RecordCreate.useCreateRecord();
  const open = PaneNavigate.useOpenNext();
  let input: HTMLInputElement | undefined;

  const upload = (file: File) => {
    if (!file.size || file.size > Api.maxFileSize) {
      toast.error(new RecordFiles.InvalidFileSize({ size: file.size }).message);

      return;
    }

    create({ upload: file }, (record) => open(PaneSchema.make.record({ id: record.id })));
  };

  return (
    <Show when={writable()}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        rounded="full"
        title="Upload file (up to 50 MB)"
        aria-label="Upload file"
        onClick={() => input?.click()}
      >
        <UploadIcon />
      </Button>
      <input
        ref={(element) => {
          input = element;
        }}
        hidden
        type="file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";

          if (file) upload(file);
        }}
      />
    </Show>
  );
}

export function Root(props: { recordId: Model.RecordId; extension: string | undefined }) {
  const focus = Focus.useNode();
  const [file] = useAtomResource(() => fileByRecord()(props.recordId));

  const audio = createMemo(() => {
    const blob = file();

    return FilePlayback.canPreview(blob.type) ? blob : undefined;
  });

  const url = createMemo(() => {
    const url = URL.createObjectURL(file());
    onCleanup(() => URL.revokeObjectURL(url));

    return url;
  });

  const record = BranchRt.useStream(() => {
    const id = props.recordId;

    return RecordCache.Service.use((cache) => cache.changes(id)).pipe(Stream.unwrap);
  });

  const filename = createMemo(() => {
    return FileName.forDownload({
      recordId: props.recordId,
      title: Option.getOrNull(record())?.title ?? null,
      extension: props.extension,
    });
  });

  return (
    <Surface.Root highlighted={focus.highlightWithin()}>
      <Errored fallback={null}>
        <Loading fallback={null}>
          <Show when={audio()} keyed>
            {(blob) => <AudioPreview blob={blob} />}
          </Show>
        </Loading>
      </Errored>
      <DescriptionList.Root>
        <DescriptionList.Row>
          <DescriptionList.Term>File</DescriptionList.Term>
          <DescriptionList.Details>
            <Errored fallback={<span class="block py-1 text-error-fg">File unavailable</span>}>
              <Loading fallback={<span class="block py-1 text-fg-subtle">Waiting for file…</span>}>
                <a
                  class={buttonVariants({ variant: "outline", size: "xs" })}
                  href={url()}
                  download={filename()}
                >
                  <DownloadIcon />
                  Download
                </a>
              </Loading>
            </Errored>
          </DescriptionList.Details>
        </DescriptionList.Row>
      </DescriptionList.Root>
    </Surface.Root>
  );
}

function AudioPreview(props: { blob: Blob }) {
  const player = AudioPlayer.use(Effect.sync(() => props.blob));

  return (
    <div class="px-2">
      <Show
        when={!player.failed()}
        fallback={<Surface.Error>Audio preview unavailable</Surface.Error>}
      >
        <AudioPlayer.RowBody>
          <AudioPlayer.Waveform mount={player.mount} />
          <AudioPlayer.Duration seconds={player.durationSeconds()} />
          <AudioPlayer.Controls>
            <AudioPlayer.PlayPauseButton player={player} />
          </AudioPlayer.Controls>
        </AudioPlayer.RowBody>
      </Show>
    </div>
  );
}

const fileByRecord = GraphRt.bind((rt) => {
  return Atom.family((recordId: Model.RecordId) => rt.atom(readFile(recordId)));
});

const readFile = Effect.fn("ComponentsRecordFileRecord.readFile")(function* (
  recordId: Model.RecordId,
) {
  const file = yield* FileSync.waitForLocalFile(recordId);
  const missing = yield* FileContent.isMissing(file);

  if (missing) return yield* new RecordFiles.MissingFile({ recordId });

  return yield* FilePlayback.prepare(file);
});

export * as FileRecord from "./file-record";
