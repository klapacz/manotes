import { linkOptions, redirect } from "@tanstack/solid-router";
import { Effect, Match, Types } from "effect";
import { GraphAccessRt } from "./graph-access-rt";
import { GraphRtManager } from "./graph-rt-manager";
import type { GraphLayer } from "./graph-layer";
import type { GraphDestination } from "./graph-destination";

export const redirectLinkOptions = (
  state: Types.ExtractTag<GraphRtManager.State, "Locked" | "Missing">,
  returnTo?: GraphDestination.Destination,
) => {
  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Missing: () => {
        return linkOptions({
          to: "/",
          replace: true,
        });
      },
      Locked: ({ record }) => {
        return linkOptions({
          to: "/$graph/unlock",
          params: { graph: record.localGraphId },
          search: { returnTo },
          replace: true,
        });
      },
    }),
  );
};

export const getReadyOrRedirect = async (localGraphId: string) => {
  const state = await GraphAccessRt.managed.runPromise(
    GraphRtManager.Service.use((manager) => manager.find(localGraphId)),
  );

  if (GraphRtManager.State.$is("Ready")(state)) return state;

  throw redirect(redirectLinkOptions(state));
};

export const runPromiseOrRedirect = <A, E>(
  localGraphId: string,
  effect: Effect.Effect<A, E, GraphLayer.Services>,
) => getReadyOrRedirect(localGraphId).then((ready) => ready.rt.runPromise(effect));

export const runPromiseExitOrRedirect = <A, E>(
  localGraphId: string,
  effect: Effect.Effect<A, E, GraphLayer.Services>,
) => getReadyOrRedirect(localGraphId).then((ready) => ready.rt.runPromiseExit(effect));

export * as GraphRtRouter from "./graph-rt-router";
