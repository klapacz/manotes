import { useAtomValue } from "../lib/atom-solid";
import { createFileRoute, Navigate, Outlet } from "@tanstack/solid-router";
import { GraphNavbar } from "../components/graph-navbar";
import { MatchAsyncResult, MatchTag, createSyncedAtom } from "../lib";
import { GraphRt } from "../lib/graph-rt";
import { GraphRtRouter } from "../lib/graph-access/graph-rt-router";
import { GraphRtManager } from "../lib/graph-access/graph-rt-manager";
import { GraphAccessRt } from "../lib/graph-access/graph-access-rt";
import { Stream } from "effect";
import { GraphDestination } from "../lib/graph-access/graph-destination";

export const Route = createFileRoute("/$graph")({
  component: RouteComponent,
});

function RouteComponent() {
  const params = Route.useParams();
  const returnTo = GraphDestination.useCurrent();
  const localGraphIdAtom = createSyncedAtom(() => params().graph);

  const stateAtom = GraphAccessRt.atom.atom((get) => {
    return GraphRtManager.Service.use((manager) => {
      return manager.findReactive(get(localGraphIdAtom));
    }).pipe(Stream.unwrap);
  });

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
                  class="flex flex-col overflow-hidden"
                  style={{
                    height: "calc(var(--app-height, 100svh) - var(--editor-toolbar-height, 0px))",
                  }}
                >
                  <GraphNavbar />
                  <div class="min-h-0 flex-1">
                    <Outlet />
                  </div>
                </div>
              </GraphRt.Provider>
            ),
          }}
        />
      )}
    />
  );
}
