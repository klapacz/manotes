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
import type { StreamSwitch } from "../../lib/record/stream-switch";

const icons = new Map([
  ["system:documents", Layers],
  ["system:properties", SlidersHorizontal],
  ["system:files", Paperclip],
  ["system:presets", Bookmark],
  ["system:clients", Bot],
  ["system:branches", GitBranch],
  ["system:rules", ListFilter],
]);

export function StreamIcon(props: { choice?: StreamSwitch.Choice; class?: string }) {
  const icon = () => props.choice && icons.get(props.choice.value);

  return <Dynamic component={icon()} class={props.class} />;
}
