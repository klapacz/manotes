import { Effect } from "effect";
import { Atom } from "effect/reactivity";
import { GraphAccessRt } from "../graph-access-rt";
import { GraphAccessCommandsDelete } from "./delete";
import { GraphAccessCommandsProvision } from "./provision";
import { GraphAccessCommandsSync } from "./sync";
import { GraphAccessCommandsUnlock } from "./unlock";
import { GraphAccessCommandsRename } from "./rename";

export const deleteLocal = GraphAccessRt.atom.fn(
  Effect.fn("GraphAccessCommandsAtom.deleteLocal")(function* (localGraphId: string) {
    const service = yield* GraphAccessCommandsDelete.Service;
    yield* service.deleteLocal(localGraphId);
  }),
);

export type OpenCloudOnDeviceInput = GraphAccessCommandsProvision.OpenCloudOnDeviceInput;

export const openCloudOnDevice = GraphAccessRt.atom.fn(
  Effect.fn("GraphAccessCommandsAtom.openCloudOnDevice")(function* (opts: OpenCloudOnDeviceInput) {
    const service = yield* GraphAccessCommandsProvision.Service;

    return yield* service.openCloudOnDevice(opts);
  }),
);

export type UploadInput = GraphAccessCommandsSync.UploadInput;

export const upload = GraphAccessRt.atom.fn(
  Effect.fn("GraphAccessCommandsAtom.upload")(function* (opts: UploadInput) {
    const service = yield* GraphAccessCommandsSync.Service;

    return yield* service.upload(opts);
  }),
);

export const detach = Atom.family((localGraphId: string) => {
  return GraphAccessRt.atom.fn(
    Effect.fn("GraphAccessCommandsAtom.detach")(function* (allowPendingDownloads: boolean) {
      const service = yield* GraphAccessCommandsSync.Service;

      return yield* service.detach({ localGraphId, allowPendingDownloads });
    }),
  );
});

export type UnlockCloudGraphInput = GraphAccessCommandsUnlock.UnlockCloudGraphInput;

export const unlockCloudGraph = GraphAccessRt.atom.fn(
  Effect.fn("GraphAccessCommandsAtom.unlockCloudGraph")(function* (opts: UnlockCloudGraphInput) {
    const service = yield* GraphAccessCommandsUnlock.Service;

    return yield* service.unlockCloudGraph(opts);
  }),
);

export type RenameGraphInput = GraphAccessCommandsRename.RenameGraphInput;

export const renameGraph = GraphAccessRt.atom.fn(
  Effect.fn("GraphAccessCommandsAtom.renameGraph")(function* (opts: RenameGraphInput) {
    const service = yield* GraphAccessCommandsRename.Service;

    return yield* service.renameGraph(opts);
  }),
);
