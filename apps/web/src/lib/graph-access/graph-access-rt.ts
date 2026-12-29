import { BrowserCrypto } from "@effect/platform-browser";
import { Layer, ManagedRuntime, Stream } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { GraphAccessCommandsDelete } from "./commands/delete";
import { GraphAccessCommandsProvision } from "./commands/provision";
import { GraphAccessCommandsRename } from "./commands/rename";
import { GraphAccessCommandsSync } from "./commands/sync";
import { GraphAccessCommandsUnlock } from "./commands/unlock";
import { KeyStore } from "./key-store/service";
import { SessionService } from "./session/service";
import { GraphRtManager } from "./graph-rt-manager";
import { GraphAccessLocalRegistryLayer } from "./local-registry/layer";
import { RemoteRegistryService } from "./remote-registry/service";

export const registry = AtomRegistry.make({ defaultIdleTTL: 400 });

const GraphAccessLayer = Layer.mergeAll(
  GraphAccessLocalRegistryLayer.Layer,
  RemoteRegistryService.Service.layer,
  KeyStore.Service.layer,
  SessionService.Service.layer,
  GraphRtManager.Service.layer,
  GraphAccessCommandsDelete.Service.layer,
  GraphAccessCommandsProvision.Service.layer,
  GraphAccessCommandsRename.Service.layer,
  GraphAccessCommandsSync.Service.layer,
  GraphAccessCommandsUnlock.Service.layer,
).pipe(
  Layer.provideMerge(Layer.succeed(AtomRegistry.AtomRegistry, registry)),
  Layer.provideMerge(BrowserCrypto.layer),
);

const memoMap = Layer.makeMemoMapUnsafe();

export const atom = Atom.context({ memoMap })(GraphAccessLayer);

export const managed = ManagedRuntime.make(GraphAccessLayer, { memoMap });

export const graphState = (localGraphId: Atom.Atom<string>) => {
  // An idle route would reopen the runtime when detach updates the registry.
  return atom
    .atom((get) => {
      return GraphRtManager.Service.use((manager) => {
        return manager.findReactive(get(localGraphId));
      }).pipe(Stream.unwrap);
    })
    .pipe(Atom.setIdleTTL(0));
};

export * as GraphAccessRt from "./graph-access-rt";
