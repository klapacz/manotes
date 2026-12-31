import { Match, Stream } from "effect";
import { Show } from "solid-js";
import { GraphRt, createAtomStore } from "../lib";
import { sampleLatest } from "../lib/primitives/stream/sample-latest";
import { GraphWorkerClient } from "../lib/graph-worker.client";
import { SyncStatusLocal } from "@manotes/shared/graph-sync/status.schema";
import { cx } from "../lib/cva";

const initialStatus = new SyncStatusLocal({ mode: "local" });

const SyncStatus = GraphRt.bind((rt) => {
  return rt.atom(
    GraphWorkerClient.Service.useSync((svc) => svc.client.syncStatusStream({})).pipe(
      Stream.unwrap,
      sampleLatest("1 second"),
    ),
  );
});

const DownloadStatus = GraphRt.bind((rt) => {
  return rt.atom(
    GraphWorkerClient.Service.useSync((svc) => svc.client.downloadStatusStream({})).pipe(
      Stream.unwrap,
      sampleLatest("1 second"),
    ),
  );
});

export function DownloadStatusIndicator() {
  const status = createAtomStore(DownloadStatus, "Idle");

  return (
    <Show when={status.value !== "Idle"}>
      <div
        role="status"
        class={cx(
          "rounded-md border px-3 py-2 text-xs",
          status.value === "Retrying"
            ? "bg-warning-bg-subtle border-warning-border text-warning-fg-subtle"
            : "bg-success-bg-subtle border-success-border text-success-fg-subtle",
        )}
      >
        {status.value === "Retrying" ? "Download failed. Retrying…" : "Downloading files"}
      </div>
    </Show>
  );
}

export function SyncStatusIndicator() {
  const status = createAtomStore(SyncStatus, initialStatus);

  // Keep the element mounted when Ready: scripts/enter.ts reads its sync attributes.
  return (
    <Show when={status.value.mode === "cloud" ? status.value : null}>
      {(cloud) => (
        <div
          hidden={cloud().syncState === "Ready"}
          data-sync-state={cloud().syncState}
          data-sync-pending={String(cloud().hasPending)}
          class={cx(
            "rounded-md border px-3 py-2 text-xs",
            Match.value(cloud().syncState).pipe(
              Match.whenOr(
                "Ready",
                "Committing",
                () => "bg-success-bg-subtle border-success-border text-success-fg-subtle",
              ),
              Match.whenOr(
                "Bootstrapping",
                "Disconnected",
                "Failed",
                () => "bg-warning-bg-subtle border-warning-border text-warning-fg-subtle",
              ),
              Match.exhaustive,
            ),
          )}
        >
          Sync: {cloud().syncState}
          <Show when={cloud().hasPending}> &middot; pending changes</Show>
        </div>
      )}
    </Show>
  );
}
