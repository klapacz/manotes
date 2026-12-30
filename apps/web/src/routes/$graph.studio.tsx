import { createFileRoute } from "@tanstack/solid-router";
import { GraphSidebar } from "../components/graph-sidebar";
import { SqliteStudio } from "../dev/studio";

// Dev-only SQL console for the active graph's local database, powered by an
// embedded Outerbase Studio iframe. Visit /<graph>/studio.
export const Route = createFileRoute("/$graph/studio")({
  component: () => (
    <div class="flex h-full flex-col">
      <GraphSidebar.ExpandButton />
      <SqliteStudio class="min-h-0 w-full flex-1 border-0" />
    </div>
  ),
});
