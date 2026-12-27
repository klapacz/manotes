import { Match, Stream } from "effect";
import { Show } from "solid-js";
import { bindGraphRt, createAtomStore } from "../lib";
import { sampleLatest } from "../lib/primitives/stream/sample-latest";
import { GraphWorkerClient } from "../lib/graph-worker.client";
import { SyncStatusLocal } from "@manotes/shared/graph-sync/status.schema";
import { cx } from "../lib/cva";

const initialStatus = new SyncStatusLocal({ mode: "local" });

const SyncStatus = bindGraphRt((rt) => {
  return rt.atom(
    GraphWorkerClient.Service.useSync((svc) => svc.client.syncStatusStream({})).pipe(
      Stream.unwrap,
      sampleLatest("1 second"),
    ),
  );
});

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
