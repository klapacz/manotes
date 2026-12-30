import { PanelLeftOpen } from "@lucide/solid";
import { createContext, createSignal, Show, useContext, type ParentProps } from "solid-js";
import { useIsMobile } from "../lib/use-mobile";
import { Button } from "./ui/button";

const Context = createContext<{
  onNavigate: () => void;
  collapsed: () => boolean;
  toggle: () => void;
}>();

export function Provider(props: ParentProps) {
  const mobile = useIsMobile();
  const [collapsed, setCollapsed] = createSignal(mobile());

  const sidebar = {
    collapsed,
    onNavigate: () => {
      if (mobile()) setCollapsed(true);
    },
    toggle: () => setCollapsed((value) => !value),
  };

  return <Context value={sidebar}>{props.children}</Context>;
}

export function use() {
  return useContext(Context);
}

export function ExpandButton() {
  const sidebar = use();

  return (
    <Show when={sidebar.collapsed()}>
      <Button
        variant="ghost"
        size="icon-sm"
        title="Expand sidebar"
        aria-label="Expand sidebar"
        onClick={sidebar.toggle}
      >
        <PanelLeftOpen />
      </Button>
    </Show>
  );
}

export * as GraphSidebar from "./graph-sidebar";
