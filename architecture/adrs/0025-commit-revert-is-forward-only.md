# Commit Revert Is Forward-Only

- Status: accepted
- Date: 2026-12-05
- Deciders: OBTS maintainers

## Context

The server already integrates every device change, conflict resolution and note restore as a new commit on canonical main. A sync batch arrives as *one* commit, so the smallest useful undo of a mistaken batch is a commit-level one. Per-note restore only reverses one path at a time, which is unusable for a batch that touched dozens of notes: the owner would have to find and restore each path separately, and would have no single reviewed view of what undoing the batch means.

`OBTS-SAF-007` states that recovery and restore are forward-only and that any future reversal operation also advances canonical history. It left "any future reversal operation" unnamed and therefore unbound by a concrete rule.

The dashboard already carries the machinery a reversal needs: a review package built on canonical trees, per-file decisions with line-by-line and edited outcomes, a server-derived reviewed candidate, and a prepared ref transition with startup roll-forward. Reverting a commit is exactly the same review against a different second side.

## Decision

A commit revert is one new canonical commit whose parents are current main and the commit being reverted. Nothing is rewritten, no ref is reset, and the reverted commit stays reachable through the second parent. Reverting a revert is therefore an ordinary revert of an ordinary commit.

The candidate is the three-way merge Git itself defines for `git revert`: the commit being reverted is the merge base, current main is "ours", and the commit's first parent is "theirs". That maps onto the conflict-resolution candidate builder without a second implementation, so the review package, per-file decision units, line-by-line assembly and reviewed-candidate fingerprint are the ones the conflict workbench already uses.

The dashboard gains a Commits tab beside Files. Each canonical commit shows its time, derived origin, subject and changed-file count, and opens the same workbench in revert mode with sides labelled **Current main** and **Before `<short sha>`**. The offered decisions are keep current, revert the whole file, line by line, and edited final content; keep-both and insert-both are never offered because a historical tree has no second author. The primary action reviews the result and then applies exactly the reviewed candidate.

Staleness follows `ADR 0022`: a main advance that touches nothing reviewed keeps the review current, and applying on current main must make identical path changes to the reviewed candidate. Applying requires the reviewed tree and a review fingerprint that also binds the folder outcomes.

Folder outcomes come from the commit's retained `main_advanced` event, inverted: folders the commit created are removed, folders it deleted are recreated. Git cannot represent an empty folder, so that record is the only authority. When the event has been pruned the review says so and reverts files only.

The three-way candidate is validated under the resulting root policy, and a revert that changes the root `.gitignore` requires every paired device to advertise the root-ignore capability, exactly as a settings save does. A revert may restore a path that a restricted platform cannot store; that is a device-local block, not a server rejection, because canonical history is platform-neutral.

This decision needs no new formal model. `OBTS-FM-017` already bounds the transition a dashboard-authored canonical commit makes — preview, prepared tree, compare-and-swap, crash, roll-forward, plus a `PreparedRepairCurrent` invariant and a stale-review negative control. A revert adds an instance of that transition, not a new ordering, concurrency or recovery question, so `architecture/models/formal/` and its checks are unchanged.

## Rejected Alternatives

- Reset `refs/heads/main` back to the parent, or rewrite history. Devices have already applied the commit; rewriting published history violates `OBTS-SAF-007` and the local-change preservation invariant.
- Loop per-note restore over every path the commit touched. It cannot express a rename as one decision, produces one commit per path, and gives no reviewed view of the batch as a whole.
- Revert in the plugin or Bridge. Those are device-side writers that propose through the ordinary push protocol; a reversal is a canonical decision about shared history and belongs where the review and the durable ref transition already live.
- Store a separate revert log or revert table. The operation row plus the commit body (`revert_of=`) is sufficient durable evidence, and a second table would create a competing history authority.
- Block large or root-adjacent reverts. The owner asked for one-step undo of a batch, and a large revert is reversible by another revert. The dashboard instead states the file count and requires an explicit confirmation naming it.

## Consequences

- Undoing a batch is one review and one commit, and it is itself revertible.
- A revert restores the bytes from before the commit. If a later commit changed the same file, the whole-file choice discards those later bytes; line-by-line or edited content is how the owner keeps them, and the review shows both sides.
- Folder outcomes are lost once the source event is pruned; the review then reverts files only and says so.
- A revert cannot resurrect content that the current root policy excludes. The candidate is validated under its own policy and the apply is refused with an explicit code instead of writing an excluded path.
- A revert that changes the root `.gitignore` needs every paired device to be capable, so an outdated offline device can delay exactly that class of revert.

## Implementation / regression mapping

| Seam | Implementation | Executable evidence |
| --- | --- | --- |
| Revert candidate and fingerprint | `src/server/revertCandidate.ts`; `src/server/syncService.ts` `buildRevertCandidate`, `previewRevert`, `applyRevert` | `tests/commit-provenance.test.ts` three-way slots, fingerprint and choice table |
| Forward two-parent commit and prepared transition | `src/server/gitService.ts` `createRevertMergeCommitObject`; `src/server/syncService.ts` `commitPreparedRevert`; `src/server/app.ts` `rollForwardPreparedOperation` | `tests/commit-revert-server.test.ts` revert, revert-of-a-revert, idempotent retry and crash roll-forward |
| Staleness and policy admission | `src/server/syncService.ts` `revertReviewedRecord`, `reviewedMainAdvanceOverlaps`, `validateRevertTree`, `requireRevertRootIgnoreAdmission` | `tests/commit-revert-server.test.ts` intersecting/non-intersecting advance and redacted plugin bodies |
| Commit list provenance | `src/server/commitProvenance.ts`; `src/server/syncService.ts` `listCommits`, `getCommitDetail` | `tests/commit-provenance.test.ts`; `tests/commit-revert-server.test.ts` paging and batch search |
| Dashboard tabs, deep links and revert workbench | `frontend/dashboard/src/router.ts`, `components/CommitList.svelte`, `components/CommitDetail.svelte`, `components/ConflictWorkbench.svelte`, `App.svelte` | `tests/dashboard-router.test.ts`, `tests/conflict-workbench-ui.test.ts`, `tests/conflict-decisions.test.ts`, `scripts/check-dashboard-browser.mjs` |
