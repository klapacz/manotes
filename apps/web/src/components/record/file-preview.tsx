import type { JSX } from "@solidjs/web";
import type { PDFDocumentLoadingTask, PDFPageProxy } from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { Effect } from "effect";
import { createEffect, createSignal, Show } from "solid-js";
import { AudioPlayer } from "../audio-player";
import { ArrowsInIcon, ArrowsOutIcon, ExternalLinkIcon } from "../icons";
import { Button, buttonVariants } from "../ui/button";
import { Surface } from "../ui/surface";

type PreviewProps = { url: string; filename: string };

export function Video(props: PreviewProps & { blob: Blob }) {
  const [audioOnly, setAudioOnly] = createSignal(false);
  const [failed, setFailed] = createSignal(false);

  return (
    <Show when={!audioOnly()} fallback={<Audio blob={props.blob} />}>
      <Show when={!failed()} fallback={<Surface.Error>Video preview unavailable</Surface.Error>}>
        <video
          class="mb-2 aspect-video w-full rounded-md bg-black-a12 object-contain"
          aria-label={props.filename}
          controls
          playsinline
          preload="metadata"
          src={props.url}
          onLoadedMetadata={(event) => {
            // file-type also reports audio-only WebM recordings as video/webm.
            setAudioOnly(event.currentTarget.videoWidth === 0);
          }}
          onError={() => setFailed(true)}
        />
      </Show>
    </Show>
  );
}

export function Audio(props: { blob: Blob }) {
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

export function Image(props: PreviewProps) {
  const [failed, setFailed] = createSignal(false);
  const [cropped, setCropped] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  const action = () => (expanded() ? "Collapse image" : "Expand image");

  return (
    <Show when={!failed()} fallback={<Surface.Error>Image preview unavailable</Surface.Error>}>
      <Frame
        {...props}
        actions={
          <Show when={cropped()}>
            <Button
              variant="ghost"
              size="icon-sm"
              class="relative z-10 [&_svg]:size-4"
              type="button"
              aria-label={action()}
              title={action()}
              aria-expanded={expanded() ? "true" : "false"}
              onClick={() => setExpanded(!expanded())}
            >
              <Show when={expanded()} fallback={<ArrowsOutIcon />}>
                <ArrowsInIcon />
              </Show>
            </Button>
            <span class="mx-0.5 h-4 w-px bg-border" />
          </Show>
        }
      >
        <img
          class={expanded() ? "w-full" : "aspect-video w-full object-cover object-top"}
          src={props.url}
          alt={props.filename}
          onLoad={(event) => {
            const image = event.currentTarget;
            setCropped(image.naturalHeight * 16 !== image.naturalWidth * 9);
          }}
          onError={() => setFailed(true)}
        />
      </Frame>
    </Show>
  );
}

export function Pdf(props: PreviewProps) {
  const [canvas, setCanvas] = createSignal<HTMLCanvasElement>();
  const [failed, setFailed] = createSignal(false);

  createEffect(
    () => ({ canvas: canvas(), url: props.url }),
    (input) => {
      if (!input.canvas) return;
      let disposed = false;
      let task: PDFDocumentLoadingTask | undefined;

      async function render(canvas: HTMLCanvasElement) {
        const pdfjs = await import("pdfjs-dist");

        if (disposed) return;
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
        task = pdfjs.getDocument({ url: input.url });
        const document = await task.promise;
        const page = await document.getPage(1);

        if (disposed) return;

        await renderThumbnail(canvas, page);
      }

      function dispose() {
        if (disposed) return;
        disposed = true;
        void task?.destroy();
      }

      void render(input.canvas)
        .catch(() => {
          if (!disposed) setFailed(true);
        })
        .finally(dispose);

      return dispose;
    },
  );

  return (
    <Show when={!failed()} fallback={<Surface.Error>PDF preview unavailable</Surface.Error>}>
      <Frame {...props}>
        <canvas ref={setCanvas} class="aspect-video w-full" />
      </Frame>
    </Show>
  );
}

async function renderThumbnail(canvas: HTMLCanvasElement, page: PDFPageProxy) {
  // Render only the visible top of the first page.
  const size = page.getViewport({ scale: 1 });
  canvas.width = Math.ceil(canvas.clientWidth * window.devicePixelRatio);
  canvas.height = Math.ceil(canvas.clientHeight * window.devicePixelRatio);
  const scale = Math.max(canvas.width / size.width, canvas.height / size.height);
  const offsetX = (canvas.width - size.width * scale) / 2;
  const viewport = page.getViewport({ scale, offsetX });
  await page.render({ canvas, viewport }).promise;
}

function Frame(props: PreviewProps & { children: JSX.Element; actions?: JSX.Element }) {
  return (
    <div class="relative mb-2 grid overflow-hidden rounded-md bg-control">
      <div class="col-start-1 row-start-1">{props.children}</div>
      <div class="col-start-1 row-start-1 m-2 flex items-center place-self-end rounded-lg bg-bg/95 p-0.5 text-fg shadow-sm ring-1 ring-black-a2">
        {props.actions}
        <a
          href={props.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${props.filename} in a new tab`}
          title="Open in new tab"
          class={buttonVariants({
            variant: "ghost",
            size: "icon-sm",
            class: "after:absolute after:inset-0 [&_svg]:size-4",
          })}
        >
          <ExternalLinkIcon />
        </a>
      </div>
    </div>
  );
}

export * as FilePreview from "./file-preview";
