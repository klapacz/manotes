/* eslint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop/no-runtime-typeof -- Guest code runs in Psychoscript. The host validates each constructor. */
// eslint-disable-next-line no-unused-vars -- Called by the host during session initialization.
function createView(setup, iconNames) {
  let nextId = 0;
  let active;
  const actions = new Map();
  const parts = new Map();
  const signals = new WeakSet();

  function register(id, render, memo = false) {
    const owner = { render, memo, actions: [], children: [] };
    parts.set(id, owner);

    return owner;
  }

  function part(render, memo = false) {
    const id = nextId++;
    register(id, render, memo);
    active?.children.push(id);

    return id;
  }

  function remove(id) {
    const owner = parts.get(id);

    if (!owner) return;
    release(owner);

    for (const child of owner.slots ?? []) remove(child);

    parts.delete(id);
    bridge.remove(id);
  }

  function release(owner) {
    for (const id of owner.actions) actions.delete(id);
    owner.actions = [];

    for (const id of owner.children) remove(id);
    owner.children = [];
  }

  function mount(value) {
    if (value == null || value === false) return [];

    if (Array.isArray(value)) return value.flatMap(mount);

    if (signals.has(value)) return [value.mount(nextId++)];

    if (typeof value === "function") return [bridge.node({ _tag: "region", id: part(value) })];

    if (typeof value === "object") return [value.mount()];

    return [bridge.node({ _tag: "text", text: String(value) })];
  }

  function signal(initial) {
    const read = bridge.signal(initial);
    signals.add(read);
    read.update = (fn) => read.set(fn(read()));
    read.toggle = () => read.set(!read());

    return read;
  }

  function memo(compute) {
    // Keep the derived value (including Maps and record arrays) inside the VM.
    const version = bridge.signal(0);
    let value;
    let revision = 0;

    const id = part(() => {
      const next = compute();

      if (next?.then) throw new Error("ui.memo requires a synchronous calculation.");

      if (Object.is(value, next)) return;
      value = next;
      version.set(++revision);
    }, true);

    render(id);

    return () => {
      if (!active) refresh(true);
      version();

      return value;
    };
  }

  function mountSlot(slot, item, child, list) {
    // Streams return new objects on every emission. Compare the data within
    // a retained key so a reorder alone doesn't replace its callbacks.
    const signature = list && typeof item === "object" ? JSON.stringify(item) : item;

    let row = parts.get(slot.id);

    if (!row || !Object.is(row.signature, signature) || row.type !== typeof item) {
      const build = () => (typeof child === "function" ? child(item) : child);

      if (!row) row = register(slot.id, build);
      else row.render = build;

      row.type = typeof item;
      row.signature = signature;
      render(slot.id);
    }

    return { mount: () => slot.handle };
  }

  function flow(source, key, build, fallback) {
    return {
      mount() {
        // Create the Solid control under the parent, so it outlives each
        // evaluation of the source and owns the retained child slots.
        const select = bridge.flow(!!key);

        const id = part(() => {
          const value = typeof source === "function" ? source() : source;

          if (key && !Array.isArray(value)) throw new Error("ui.for expects an array.");
          const { slots, removed } = select(key ? value.map((item) => key(item)) : !!value);

          for (const stale of removed) remove(stale);
          active.slots = slots.map((slot) => slot.id);

          return slots.map((slot, index) => {
            if (slot.fallback) return mountSlot(slot, null, fallback, false);

            return mountSlot(slot, key ? value[index] : value, build, !!key);
          });
        });

        return bridge.node({ _tag: "region", id });
      },
    };
  }

  function each(items, key, build) {
    if (build === undefined) {
      build = key;
      key = (item) => item?.id ?? item;
    }

    if (typeof key !== "function" || typeof build !== "function") {
      throw new Error("ui.for expects a row builder.");
    }

    return flow(items, key, build);
  }

  function element(tag) {
    return (content, options) => ({
      mount: () => bridge.node({ ...options, _tag: tag, content: mount(content) }),
    });
  }

  function action(fn) {
    const id = nextId++;
    active.actions.push(id);
    actions.set(id, fn);

    return id;
  }

  const ui = {
    signal,
    memo,
    for: each,
    show: (when, content, fallback) => flow(when, null, content, fallback),
    format: { date: formatDate },
    link: ({ variant = "muted", ...target }) => ({
      mount: () => bridge.node({ _tag: "link", target, variant }),
    }),
    editor: (id) => ({ mount: () => bridge.node({ _tag: "editor", id }) }),
    icon: Object.fromEntries(
      iconNames.map((name) => [name, { mount: () => bridge.node({ _tag: "icon", name }) }]),
    ),
    button: (content, fn, options) => ({
      mount: () => {
        return bridge.node({
          ...options,
          _tag: "button",
          action: action(fn),
          content: mount(content),
        });
      },
    }),
    picker: ({ label, value, options, onChange }) => ({
      mount: () => {
        return bridge.node({
          _tag: "picker",
          label,
          value,
          options: options.map((option) => ({
            label: option.label,
            value: option.value,
            action: action(() => onChange(option.value)),
          })),
        });
      },
    }),
    surface: ({ header, content }) => ({
      mount: () => bridge.node({ _tag: "surface", header: mount(header), content: mount(content) }),
    }),
    stack: element("stack"),
    fields: (fields) => ({
      mount: () => {
        return bridge.node({
          _tag: "fields",
          entries: Object.entries(fields).map(([term, value]) => ({ term, details: mount(value) })),
        });
      },
    }),
    table: element("table"),
    thead: element("thead"),
    tbody: element("tbody"),
    tr: element("tr"),
    th: element("th"),
    td: element("td"),
  };

  function render(id) {
    const current = parts.get(id);

    if (!current) return;
    const parent = active;
    release(current);
    active = current;
    bridge.begin(id, current.memo);

    try {
      const value = current.render();

      if (!current.memo) bridge.commit(mount(value));
    } finally {
      bridge.end();
      active = parent;
    }
  }

  async function start() {
    const id = part(() => root);

    const root = await setup(ui, {
      stream: (filter = []) => bridge.stream(filter),
      list: api.list,
      createRecord: api.createRecord,
      editRecord: api.editRecord,
    });

    if (root === undefined) throw new Error("Return UI from the view block.");
    render(id);
    refresh();
  }

  function refresh(memosOnly = false) {
    for (let id = bridge.next(memosOnly); id != null; id = bridge.next(memosOnly)) render(id);
  }

  async function click(id) {
    await actions.get(id)?.();
    refresh();
  }

  return { start, refresh, click };
}
