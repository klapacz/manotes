import { Data, Effect, Exit } from "effect";
import { createSignal, For, Show } from "solid-js";
import { toast } from "./ui/sonner";
import { GraphEncryption } from "@manotes/shared/graph-encryption";
import { GraphRt } from "../lib";
import { KeyStore } from "../lib/graph-access/key-store/service";
import { LocalRegistry } from "../lib/graph-access/local-registry";
import { FileSync } from "../lib/file-sync";
import { RecordFiles } from "../lib/record-files";
import { GraphBackupFile } from "../lib/graph-backup/file";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { PrimaryColor } from "../lib/primary-color";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuItemLink,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { ChevronLeftIcon, ChevronsUpDownIcon, DownloadIcon, LockIcon, PaletteIcon } from "./icons";
import { GraphAccessRt } from "../lib/graph-access/graph-access-rt";
import { useAtom } from "../lib/atom-solid";
import { Button, toolbarMenuClass } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPortal,
  DialogTitle,
} from "./ui/dialog";
import { GraphSidebar } from "./graph-sidebar";
import { Database } from "@lucide/solid";
import { OpenAIKeyModal } from "./openai-key-modal";

// Adapted from shadcn-solid using @kobalte/core 0.13.11 / solid-js 1.9.10.
// Source: .reference/shadcn-solid/apps/docs/src/registry/blocks/sidebar-01/components/nav-user.tsx
// Why: the current-graph control should own graph identity and graph actions.
// Modifications: removed avatar visuals, replaced user identity with graph identity, and wired the export backup action with Manotes backup services and toast feedback.
type ExportResult = Data.TaggedEnum<{
  PendingDownloads: {};
  Exported: {};
}>;

const ExportResult = Data.taggedEnum<ExportResult>();

const ExportBackup = GraphRt.bind((rt) => {
  return rt.fn(
    Effect.fn("ComponentsGraphMenu.exportBackup")(function* (input: {
      graph: LocalRegistry.Schema.Record;
      allowPendingDownloads: boolean;
    }) {
      if (input.graph.mode === "cloud" && !input.allowPendingDownloads) {
        const pending = yield* FileSync.hasPendingDownloads();

        if (pending) return ExportResult.PendingDownloads();
      }

      const backups = yield* GraphBackup.Service;

      const backup = yield* backups.exportBackup({
        sourceGraphDisplayName: input.graph.displayName,
        readFile: RecordFiles.readForBackup,
      });

      yield* GraphBackupFile.downloadBackupFile(backup);

      return ExportResult.Exported();
    }),
  );
});

const LockGraph = GraphAccessRt.atom.fn(
  Effect.fn("ComponentsGraphMenu.lockGraph")(function* (
    envelope: GraphEncryption.GraphKeyEnvelope,
  ) {
    const keyStore = yield* KeyStore.Service;
    yield* keyStore.remove(envelope);
  }),
);

const GraphMenuIdentity = (props: { graph: LocalRegistry.Schema.Record }) => {
  return (
    <div class="grid min-w-0 flex-1 text-left text-sm leading-tight">
      <span class="truncate font-semibold">{props.graph.displayName}</span>
      <span class="text-fg-subtle truncate text-xs">
        {LocalRegistry.Labels.graphMode(props.graph.mode)}
      </span>
    </div>
  );
};

export const GraphMenu = () => {
  const sidebar = GraphSidebar.use();
  const graph = GraphRt.use();
  const [confirmExport, setConfirmExport] = createSignal(false);
  const [exportBackupResult, exportBackup] = useAtom(ExportBackup, { mode: "promiseExit" });
  const [lockGraphResult, lockGraph] = useAtom(() => LockGraph, { mode: "promiseExit" });

  const cloudGraph = () => {
    const record = graph().record;

    return record.mode === "cloud" ? record : null;
  };

  async function handleExportBackup() {
    const allowPendingDownloads = confirmExport();
    setConfirmExport(false);
    const exit = await exportBackup({ graph: graph().record, allowPendingDownloads });

    if (Exit.isFailure(exit)) {
      toast.error("Failed to export backup");

      return;
    }

    ExportResult.$match(exit.value, {
      PendingDownloads: () => setConfirmExport(true),
      Exported: () => toast.success("Backup exported"),
    });
  }

  async function handleLockGraph(envelope: GraphEncryption.GraphKeyEnvelope) {
    const exit = await lockGraph(envelope);

    if (Exit.isFailure(exit)) toast.error("Failed to lock graph");
  }

  return (
    <DropdownMenu placement="bottom-start">
      <DropdownMenuTrigger
        render={(triggerProps) => (
          <Button
            {...triggerProps}
            variant="ghost"
            class={`${toolbarMenuClass} min-w-0 justify-start has-[>svg]:px-2.75`}
            title={graph().record.displayName}
          >
            <span class="truncate font-semibold">{graph().record.displayName}</span>
            <ChevronsUpDownIcon class="size-3.5 text-fg-subtle" />
          </Button>
        )}
      />
      <DropdownMenuPortal>
        <DropdownMenuContent class="w-64 rounded-xl p-1.5">
          <DropdownMenuGroup>
            <DropdownMenuGroupLabel class="p-0 font-normal">
              <div class="px-1 py-1.5 text-left text-sm">
                <GraphMenuIdentity graph={graph().record} />
              </div>
            </DropdownMenuGroupLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              onSelect={() => void handleExportBackup()}
              disabled={exportBackupResult().waiting}
            >
              <DownloadIcon class="size-4" />
              Export backup
            </DropdownMenuItem>
            <OpenAIKeyModal.Root />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <PaletteIcon class="size-4 text-fg-subtle" />
                <span class="flex flex-1 items-baseline justify-between gap-2">
                  <span>Primary color</span>
                  <span class="text-xs text-fg-subtle">This device</span>
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuPortal>
                <DropdownMenuSubContent class="max-h-[min(24rem,var(--available-height))] overflow-y-auto">
                  <DropdownMenuRadioGroup
                    aria-label="Primary color"
                    value={graph().primaryColor.color()}
                    onChange={(color) => graph().primaryColor.setColor(color)}
                  >
                    <For each={PrimaryColor.colors}>
                      {(color) => (
                        <DropdownMenuRadioItem value={color} class="capitalize">
                          <span
                            aria-hidden="true"
                            class="size-4 rounded-full"
                            style={{ "background-color": `var(--color-${color}-9)` }}
                          />
                          <span class="flex flex-1 items-baseline justify-between gap-2">
                            <span>{color}</span>
                            <Show when={color === "green"}>
                              <span class="text-xs text-fg-subtle">Default</span>
                            </Show>
                          </span>
                        </DropdownMenuRadioItem>
                      )}
                    </For>
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuPortal>
            </DropdownMenuSub>
            <DropdownMenuItemLink
              to="/$graph/studio"
              onClick={sidebar.onNavigate}
              params={{ graph: graph().record.localGraphId }}
            >
              <Database class="size-4" />
              Database
            </DropdownMenuItemLink>
            <Show when={cloudGraph()}>
              {(cloudGraph) => (
                <DropdownMenuItem
                  onSelect={() => void handleLockGraph(cloudGraph().graphKeyEnvelope)}
                  disabled={lockGraphResult().waiting}
                >
                  <LockIcon class="size-4" />
                  Lock graph
                </DropdownMenuItem>
              )}
            </Show>
            <DropdownMenuItemLink to="/">
              <ChevronLeftIcon class="size-4" />
              All graphs
            </DropdownMenuItemLink>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenuPortal>
      <Dialog open={confirmExport()} onOpenChange={setConfirmExport}>
        <DialogPortal>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Export backup before downloads finish?</DialogTitle>
              <DialogDescription>
                Some files may be missing from this backup. For a complete backup, wait for the
                downloads to finish.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmExport(false)}>
                Cancel
              </Button>
              <Button
                disabled={exportBackupResult().waiting}
                onClick={() => void handleExportBackup()}
              >
                Export anyway
              </Button>
            </DialogFooter>
          </DialogContent>
        </DialogPortal>
      </Dialog>
    </DropdownMenu>
  );
};
