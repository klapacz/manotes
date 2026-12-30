import { useAtomValue } from "../lib/atom-solid";
import { createFileRoute, Navigate, Outlet } from "@tanstack/solid-router";
import { GraphSidebar } from "../components/graph-sidebar";
import { Focus } from "../components/record/focus";
import { GraphNavbar } from "../components/graph-navbar";
import { MatchAsyncResult, MatchTag, createSyncedAtom } from "../lib";
import { GraphRt } from "../lib/graph-rt";
import { GraphRtRouter } from "../lib/graph-access/graph-rt-router";
import { GraphAccessRt } from "../lib/graph-access/graph-access-rt";
import { GraphDestination } from "../lib/graph-access/graph-destination";

export const Route = createFileRoute("/$graph")({
  component: RouteComponent,
});

function RouteComponent() {
  const params = Route.useParams();
  const returnTo = GraphDestination.useCurrent();
  const localGraphIdAtom = createSyncedAtom(() => params().graph);

  const stateAtom = GraphAccessRt.graphState(localGraphIdAtom);
  const state = useAtomValue(() => stateAtom);

  return (
    <MatchAsyncResult
      when={state()}
      // Use onError/onDefect instead of onFailure so we rethrow the original error
      // values into router error handling, rather than throwing the combined Cause.
      onError={(error) => {
        throw error();
      }}
      onDefect={(defect) => {
        throw defect();
      }}
      onSuccess={(state) => (
        <MatchTag
          when={state()}
          cases={{
            Missing: (state) => <Navigate {...GraphRtRouter.redirectLinkOptions(state())} />,
            Locked: (state) => (
              <Navigate {...GraphRtRouter.redirectLinkOptions(state(), returnTo())} />
            ),
            Ready: (graph) => (
              <GraphRt.Provider graph={graph}>
                {/* The mobile editor toolbar fits the shell above the keyboard. */}
                <div
                  class="relative flex overflow-hidden bg-bg-subtle font-ui antialiased [&_svg]:stroke-[1.75]"
                  style={{
                    height: "calc(var(--app-height, 100svh) - var(--editor-toolbar-height, 0px))",
                  }}
                >
                  <Focus.Provider>
                    <GraphSidebar.Provider>
                      <GraphNavbar />
                      <Workspace />
                    </GraphSidebar.Provider>
                  </Focus.Provider>
                </div>
              </GraphRt.Provider>
            ),
          }}
        />
      )}
    />
  );
}

function Workspace() {
  const sidebar = GraphSidebar.use();

  return (
    <div
      class={[
        "@container/workspace relative min-h-0 min-w-0 flex-1 bg-bg",
        { "border-l border-hairline max-md:invisible": !sidebar.collapsed() },
      ]}
    >
      <Outlet />
    </div>
  );
}
