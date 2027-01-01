import {
  Bot,
  Bookmark,
  GitBranch,
  Layers,
  ListFilter,
  Paperclip,
  SlidersHorizontal,
} from "@lucide/solid";
import { Dynamic } from "@solidjs/web";
import type { PaneSchema } from "@manotes/shared/record/pane.schema";
import type { StreamSwitch } from "../../lib/record/stream-switch";

const icons = {
  documents: Layers,
  properties: SlidersHorizontal,
  files: Paperclip,
  presets: Bookmark,
  clients: Bot,
  rules: ListFilter,
} satisfies Record<PaneSchema.SystemId, typeof Layers>;

export function StreamIcon(props: { choice?: StreamSwitch.Choice; class?: string }) {
  const icon = () => {
    const choice = props.choice;

    if (choice?._tag === "branches") return GitBranch;

    if (choice?._tag === "system") return icons[choice.id];
  };

  return <Dynamic component={icon()} class={props.class} />;
}
