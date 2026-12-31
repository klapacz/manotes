---
name: manotes-workflow
description: Kornel's personal Manotes development and guided review workflow. Use only when explicitly invoked for a thread.
---

# Manotes workflow

**V0 first (default).** Build the smallest correct implementation and review it right away. Split only if needed.

**Prototype first.** When explicitly prototyping, build broadly and iterate on the working experience together before reviewing code. Inspect the final diff, cut unnecessary changes, split it into reviewable JJ changes and begin guided review.

## Working together

- Open the workspace in a Rex.app tab in the existing Manotes session. Name the tab and the T3 thread after the Manotes task.
- Use T3's built-in preview browser instead of Dia. For UI work, send Kornel screenshots of the changed states.

## Design

- Never introduce a restriction, validation or fallback unless it follows from an explicit requirement or an existing invariant.
- Always derive data from its source. If deriving it is prohibitively expensive, discuss the tradeoff before persisting it.
- Never split a reactive read into a notification and a separate fetch.
- When a simpler implementation has a known limitation, explain it and let Kornel decide whether it's acceptable for v0.
- Extend existing implementations in place. Preserve working code and still-relevant comments.
- Keep mechanical changes such as renames and formatting in separate JJ changes from behavioral changes.
- Review your own diff. Remove anything you can omit without compromising the agreed behavior or existing invariants.
- Check whether you can reuse an existing abstraction before introducing another one.
- Check for a native Effect integration before building an adapter.
- When implementing the same behavior in multiple places, keep the structure consistent unless there's a reason to differ.
- Flag unrelated problems separately and leave them out of the diff.

## Coding conventions

- Keep business policy in services. Repositories handle SQL and take data such as filters and IDs without needing to know why the caller chose them.
- Keep validation alongside schemas.
- In Code Mode, use the isolated branch as the unit of work. Discard the draft on write failure. Avoid per-operation transactions for rollback.
- Make dependencies required unless their absence represents a meaningful application state.
- Use named errors and preserve the original failure unless the caller needs a different error to make a decision.
- Use self-exporting modules and consistent names at call sites, like `BranchRt.bind` and `BranchRt.useStream`.
- Prefer explicit, readable control flow over clever composition, even when it takes a few more lines.
- Prefer early returns over nested or inverted conditions.
- Prefer `const` for derived values. Reserve `let` for state that changes.
- Use `Effect.fn` for named, reusable Effect-returning functions.
- Derive service types from their implementations where possible.
- Give important decisions a name before branching on them. Keep `yield*` out of `if` conditions.
- A simple ternary is fine. For multiline branches, prefer `if` or Effect's `Match` helpers.
- Prefer `Data.TaggedEnum` and `$match` for distinct operation outcomes.
- Prefer `MatchTag` when rendering tagged unions in Solid components.
- Lean toward pure, functional transformations when they make the code easier to follow.
- Favor explicit types and field assignments when they make the data shape easier to see at a glance.
- Prefer direct property access over destructuring. Keep the source of each value visible where it's used.
- Keep the original field name when forwarding a value unchanged.
- Place parameter and result types immediately above the function they describe.
- Prefer named arguments when they make a call easier to understand at a glance.

## Guided review

- Before review, mark test files as reviewed in tuicr.
- Start at the entry point and follow one concrete example through the code, a few related hunks at a time. Pause after each batch for feedback.
- When fixing review comments, limit edits to the feedback and preserve already-reviewed hunks wherever possible.
- Track review progress and Fix later items on the [Manotes task](../manotes-tasks/SKILL.md#during-review-and-at-close).
