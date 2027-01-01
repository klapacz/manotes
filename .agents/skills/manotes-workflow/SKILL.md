---
name: manotes-workflow
description: Kornel's personal Manotes development and guided review workflow. Use only when explicitly invoked for a thread.
---

# Manotes workflow

**V0 first (default).** Build the smallest correct implementation and review it right away. Split only if needed.

**Prototype first.** Build enough to try the whole interaction. Iterate on the experience together. Once the behavior feels right, trim the diff and split it into reviewable JJ changes. UI approval covers the behavior you showed.

## Working together

- Open the workspace in a Rex.app tab in the existing Manotes session. Name the tab and the T3 thread after the Manotes task.
- Use T3's built-in preview browser instead of Dia. For UI work, send Kornel screenshots of the changed states.

## Design

- We make breaking changes. Don't add backward compatibility unless Kornel explicitly asks for it.
- Never introduce a restriction, validation or fallback unless it follows from an explicit requirement or an existing invariant.
- Always derive data from its source. If deriving it is prohibitively expensive, discuss the tradeoff before persisting it.
- Never split a reactive read into a notification and a separate fetch.
- When a simpler implementation has a known limitation, explain it and let Kornel decide whether it's acceptable for v0.
- When removing a behavior, find every path that implements it, including built-ins and fallbacks. Check the case where the old logic would give the wrong answer. Call out any exception before building around it.
- Extend existing implementations in place. Apply style preferences to new code. Leave working code and still-relevant comments alone.
- Before review, compare each change with its parent. For every hunk, name the requirement or invariant that would break if you reverted it. Revert the rest. Keep requested mechanical cleanup in a separate JJ change.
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
- Prefer `Data.TaggedEnum` for distinct operation outcomes and Effect's `Match` module to handle them.
- Prefer `MatchTag` when rendering tagged unions in Solid components.
- Lean toward pure, functional transformations when they make the code easier to follow.
- Favor explicit types and field assignments when they make the data shape easier to see at a glance.
- Prefer direct property access over destructuring. Keep the source of each value visible where it's used.
- Keep the original field name when forwarding a value unchanged.
- Place parameter and result types immediately above the function they describe.
- Prefer named arguments when they make a call easier to understand at a glance.

## Guided review

- Before review, find Kornel's tuicr session and mark test files as reviewed. If the marks look empty after a rebase or bookmark move, find the previous session before assuming review has restarted.
- Start with a short overview of the whole change. Say what changed, what went away and what stayed the same that Kornel might expect to change. Call out anything deferred. If the data model changed, show its shape and explain what gets stored and what gets derived. Pause here for feedback before opening the diff.
- Then follow one concrete example from the entry point through a few related hunks at a time. Explain why each change is needed. Pause after each batch and resume at the next unreviewed hunk.
- Before fixing comments, check which hunks Kornel has reviewed. Limit edits to the feedback. If a fix needs a reviewed hunk, explain why and agree on it first. Compare against the pre-fix revision and verify the review marks afterward.
- Track review progress and Fix later items on the [Manotes task](../manotes-tasks/SKILL.md#during-review-and-at-close).
