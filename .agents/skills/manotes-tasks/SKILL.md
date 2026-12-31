---
name: manotes-tasks
description: Find and update Manotes roadmap tasks, capture ideas in WIP, and follow up on deferred review notes.
---

# Manotes tasks

Keep the roadmap easy for Kornel to scan. It should show what's underway and what's next.
Use the [Manotes CLI](../manotes-cli/SKILL.md) with the `manotask` client for every call.

## Before starting work

Find the task by title or record link. Check the Manotes preset for active work.

```sh
manotes execute -g manotask <<'JS'
const records = await api.list()
const preset = records.find(r => r._tag === "preset" && r.title === "Manotes")
await api.showList("short", await api.list({ filter: preset.preset_filter }))
JS
```

- The preset shows Persistent, In progress, Todo and Backlog. For closed tasks, check `records` for Done or Cancelled.
- If no active task matches, suggest reopening a closed task or creating one before starting work.
- Refer to tasks by title. Use `manotes url -g manotask <record-id>` for links in chat and `[Title](./record-id.md)` inside notes. Never assign task codes or use `prop:id`.
- Move the task to In progress when work starts. Keep it there through review.

## Writing tasks

- Use an H1 of at most four words. Prefer `Label: topic`, such as `Filter: unchecked items` or `Props: URL`.
- Leave the body empty when the title is enough. Otherwise use short bullets in Kornel's words. Skip session logs, implementation diaries and invented requirements.
- New and reopened tasks default to High priority and Backlog unless Kornel specifies otherwise.

Create a note with `api.createRecord` and set these top-level enum properties with `prop.set`.

| Property | Property key | Value |
| --- | --- | --- |
| Kind | `SN_LMLj5K4r-0VZ5XJ9gZ` | `option:kind:task` |
| Project | `prop:project` | `option:project:manotes` |
| Priority | `prop:priority` | `option:priority:high` |
| State | `prop:state` | `option:state:backlog` |

Priorities are Urgent, High, Mid and Low. Use `option:state:in-progress` for current work.
To find other option IDs, filter `api.list()` by `owned_parent` equal to `prop:state` or `prop:priority`.

The `manotask` client omits Kind and Project from `api.listProps()`. Check an existing task's `props.top` for both.
Read back edits and leave them in Review for Kornel.

## During review and at close

- Add ideas Kornel wants to explore later to **01 WIP** as short bullets.
- Keep review state on the task itself. Update one short `## Review` section in place after each batch. Include the JJ change ID and commit hash, what's approved and where to resume.
- Under `## Fix later`, add one unchecked bullet per deferred comment. Create the section only when needed. Keep both sections separate from Kornel's own notes.
- Before closing, review outstanding Fix later bullets together. Suggest **02 Code quality** for concrete cleanup and **01 WIP** for open questions. Agree on where each goes with Kornel, then move it. Remove the temporary review section at close.
- Set `option:state:done` only after Kornel confirms the task is done.
