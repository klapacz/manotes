import type { RecordSchema } from "@manotes/shared/record.schema";
import { RuleProps } from "@manotes/shared/rule-props";
import { Stream } from "effect";
import { Atom } from "effect/reactivity";
import { LiveDocAtom } from "./live-doc.atom";
import { LiveDoc } from "./live-doc.service";
import { bindBranchRt } from "./branch-rt-atom";

export const byRecord = bindBranchRt((rt) => {
  return Atom.family((recordId: RecordSchema.Id) => {
    // Resolve branch context while selecting the atom, before its stream runs.
    const doc = LiveDocAtom.byRecord()(recordId);

    return rt.atom((get) => {
      return get.streamResult(doc).pipe(
        Stream.switchMap((state) => {
          return LiveDoc.Doc.$match(state, {
            Loading: () => Stream.never,
            Ready: ({ doc }) => RuleProps.watch({ recordId, doc }),
            Error: (error) => Stream.fail(error),
          });
        }),
      );
    });
  });
});

export * as LivePropsAtom from "./live-props.atom";
