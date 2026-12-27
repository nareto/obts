# Formal Models

Formal models are bounded refinements of stable contracts in `architecture/contracts/`. They do not define product behavior independently. Protocol-changing code or architecture changes must update an affected model and its declared revision or explicitly retire it. Mechanical revision agreement does not prove semantic conformance.

## Validation Families

`npm run test:formal` runs the complete TLC chain, including the focused atomic-rename and dashboard-protocol families. CI can select complete family entrypoints: `sync` (FM001/FM002), `bridge-body`, `workers`, `deletion`, `bridge-protocol`, `bridge-read`, `onboarding` (including recovery), `diagnostics`, `client-state` (FM008 and FM010 upload recovery), `vault-settings`, `headless-ownership` (FM013), `atomic-rename` (FM014), `dashboard-protocols` (FM016), and `name-portability` (FM017). Isolated model/config/check-manifest edits can run their entire affected family; shared model modules, checker infrastructure, unknown paths, and shared dependencies require broad formal validation. The fast metadata command invokes `--validate-only` only for sync, bridge-body, workers, deletion, bridge-protocol, and onboarding entrypoints; diagnostic admission, onboarding recovery, and client-state do not implement metadata-only mode and must never receive that flag. A selected family is a complete checker matrix, not a partial check list. Unchanged models do not prove implementation conformance; executable and operator evidence remain independently required.

## OBTS-FM-001: Local Apply And Recovery

| Field | Value |
| --- | --- |
| Status | Accepted bounded pilot |
| Architecture revision | 2 |
| Refined contracts | `OBTS-SAF-001`, `OBTS-SAF-002`, `OBTS-SAF-005` |
| Specification | `OBTSApplyRecovery.tla` |
| TLC configuration | `OBTSApplyRecovery.cfg`, `OBTSApplyRecoveryLiveness.cfg` |
| Executable check | `npm run test:formal` |
| In-place companion / revision | `OBTSApplyInPlace.tla`, revision 36; gated modify/delete safety, liveness, recovery/seam witnesses and gate-off/external controls; `OBTSStaleProposal.tla` provenance companion (revision 36, acknowledgement per-path rule revisions 62 and 92, touched footprint revision 93, captured folder settlement revision 99, folder capture of the paths under it revision 101) |
| Own-lineage companion / revision | `OBTSOwnLineageClaim.tla`, revision 105; the own-lineage base claim of `OBTS-SYNC-OWN-001` with the last-write and capture records of `OBTS-PER-OWN-001`: single-writer, deep single-writer and two-device safety, claim and ordinary-after-claim witnesses, and controls for today's records alone and for a write record lost in a crash |
| Unreadable-journal companion / revision | `OBTSApplyJournalHeal.tla`, revision 72; quarantine-before-disturb ordering, identity-bound reconstruction, evidence-derived phase, retirement proof, torn-marker repair on resume, fail-closed block and rebuild escape; six mandatory negative controls |
| Apply-lock companion / revision | `OBTSApplyLock.tla`, revision 112; how a mobile client clears an apply lock without a journal: operation slot, acknowledgement settled before the lock check, one step per read of evidence, finished and paired-again applies; eight mandatory negative controls |

The model covers one client, one path, the captured local version, one concurrent local edit, a target server version, recovery staging/publication, mutation, verification, ref and coordination publication, acknowledgement intent, cleanup, one crash, and restart. Values stand for exact bytes plus path identity and provenance.

### Durability and fairness assumptions

`PublishInitialBundle` and `PublishPostWriteBundle` mean all required snapshots, manifest data, checksums, completion marker, and local-only Git closure have been flushed as supported, atomically published, remain discoverable after restart, and verify successfully. The model deliberately does not equate a successful filesystem Promise or rename with that guarantee.

Visible mutation, journal phase, reachable local Git versions, refs, coordination, acknowledgement intent, and cleanup are durable observations and move independently at their concrete durable boundaries. `running`, `recovering`, and `crashCount` are model control state; observed/overwritten sets are ghost state used to check preservation. A crash preserves whichever durable boundaries completed; restart enters explicit validation/classification actions that resume, roll a completed boundary forward, or block.

The liveness check uses weak fairness for protocol progress and bounds crashes to one. Safety does not depend on fairness. Terminal states stutter explicitly so deadlock checking remains enabled.

### Checked properties

- every captured or subsequently observed local version retains a preservation root;
- every displaced version was present in complete recovery evidence before mutation;
- active mixed states retain a discoverable journal and recovery evidence;
- cleanup cannot claim completion before refs, coordination state, and acknowledgement intent are durable;
- failed initial recovery publication before mutation is non-destructive;
- a started apply eventually finishes or blocks under the stated fairness and crash bound.

### Negative controls and promoted counterexample

The checker requires four deliberately broken configurations to fail:

- mutation before recovery publication;
- stale-preflight overwrite without revalidation at the mutation seam;
- early journal cleanup;
- restart inferring completion from an incomplete phase.

The stale-preflight trace was promoted to `tests/plugin-large-vault.test.ts`: target-byte loading triggers a concurrent local edit, and the implementation must revalidate the path immediately before mutation rather than overwrite it.

### TLC evidence

On `tla-tools` 1.7.4 / TLC 2.19 with one worker and fingerprint polynomial 0:

- safety: 237 generated states, 163 distinct states, depth 20;
- liveness: 237 generated states, 163 distinct states, depth 20;
- all four negative controls produced bounded invariant counterexamples;
- total runtime remained below one second per check on the evaluation host.

`check-formal-model.mjs` enforces a 60-second subprocess timeout, a 1 GiB Java heap, and fewer than 100,000 distinct states. Set `TLA2TOOLS_JAR` in CI to use a pinned downloaded JAR; otherwise the installed `tla2sany` and `tlc` commands are used.

### Implementation and evidence map

| Model boundary | Concrete implementation/evidence |
| --- | --- |
| `StartApply` / planned journal | `ObtsObsidianClient.applyTargetMain` publishes `.obts/apply-journal.json` before destructive work; phase/restart tests live in `tests/phase1.test.ts`. |
| `StageInitialBundle`, `PublishInitialBundle`, `RecordRecoveryPublication` | `stageRecoveryBundleFiles` and `finalizeRecoveryBundle` stage snapshots, manifest, Git closure, checksums, completion marker, rename, then journal the bundle ID. |
| `BeginWriting`, `WriteTarget`, `BlockChangedPath`; companion copy/compare/modify/delete/recovery actions | `writeTargetFilesFromJournal` / mutation helpers are Phase-2 regression sites: verified copy outside the gate; final raw freshness compare + raw write/remove/create inside it; no live-file rename or Vault call under the claim. Directory/restore seams require expected-state guards. Production implements the revision-36 adapter gate and stale proposals, with executable assertions in `tests/plugin-adapter-write-gate.test.ts`, `tests/plugin-in-place-apply.test.ts`, `tests/plugin-large-vault.test.ts` and `tests/plugin-stale-proposal.test.ts`. |
| Post-write bundle actions | `localChangedPathsFromTree` plus `createRecoveryBundle` preserve edits detected after materialization before refs advance. |
| Ref, coordination, acknowledgement, cleanup actions | `updateRef`, `writeState`, `writePendingAppliedAcknowledgement`, and `clearApplyState` are separate durable calls. |
| `Crash`, `Restart`, recovery classifiers | `initialize`, `recoverIncompleteApplyJournal`, and `recoverBlockedApplyWithPreservedLocalChanges` classify persisted journal, visible tree, target commit, refs, and preservation evidence. |

### Gated compare/mutate companion (revision 36)

`OBTSApplyInPlace.tla` keeps the original pilot unchanged and extends the companion's verified-copy/separate-compare/separate-mutate seam. `gateHeld` excludes same-adapter writers after comparison, is released after modification/removal or error/crash, and is reacquired only after restart classification. `DeleteMutation=TRUE` interprets Target as absence; it uses `DeleteExistingFile` rather than interrupted-write behavior. Gate-off uses the historical `NonAtomicWrite=TRUE` config/ID; `ExternalWriter=TRUE` deliberately bypasses the held gate. Both modify and delete controls must fail `NoLocalVersionLost`, documenting implementation bugs or the external residual, respectively. The compare-held crash witness distinguishes a crash while the gate is actually held, not merely an arbitrary pre-write crash. Old/target/unknown recovery remains explicit; partial bytes are preserved, not inferred away from copy presence.

Final measured generated/distinct/depth baselines are in `checks.json`; each check runs below the default limits. The unchanged pilot preserves historical safety/liveness/control evidence. TLC checks the bounded intended same-adapter design, not implementation conformance or arbitrary filesystem atomicity; the implemented gate and executable regressions provide separate evidence.

### Focused stale-proposal companion (revision 36)

`OBTSStaleProposal.tla` connects FM001 preservation to FM002 immutable proposal/server semantics without widening the composed state space. Four symbolic paths are p (touched stale text/binary/delete), q (inherited canonical change, optionally a known fresh revert after horizon expiry/drain), u (untouched ordinary work), and b (a stale cohort path identical to current main in mixed binary/delete scenarios). M0 precedes natural parent K; K and D trees freeze independently at commit creation. In the mixed scenarios canonical main independently reaches D[b], while K[b] differs. Token sets and kinds stand for exact symbolic values, not actual parsing or Git algorithms. There are eight integration scenarios plus four isolated publication projections described below, two local generations, one crash, one q canonical advance and at most one later apply with a distinct newer M1. The common transition relation bounds first q/u edits before capture and the second sticky edit just after queue publication; it does not enumerate all runtime schedules.

D1/D2 classification is derived, not a scenario answer: `Changed(NaturalTree,ProposalTree)` gives the device-authored set; kind-and-content equality computes per-path identities, which are removed from divergence. Symbolic one-sided/native-text eligibility inspects that divergent set to select conflict or three-way output for each authored path. q values equal to K never enter authored changes; `InheritedCanonicalRetained` requires **exact** equality with pre-integration main on all inherited paths, including the later `new-remote-q` token, not merely retention of the original token. `AuthoredFromNaturalBase`, `IdentitySetExact`, `IdentityFilteredPerPath` and clean/mixed merge invariants independently audit those derived sets and outcomes. Mixed binary and mixed deletion witnesses combine `{b}` identity with `{p}` clean text divergence. Using the older explicit-base diff yields a false authored set and a separately witnessed false conflict after main advances q; all-or-nothing identity filtering yields a false mixed conflict.

`StaleProposalUsesAuthoringBase` checks outstanding sticky obligations/pinned base, commit intent, queued base and integration base. Admission separately freezes `admittedBase`; requests explicitly offer a base. Equal offers resume, mismatches reject without changing base/ref/main, and a matching request after rejection can progress. `RetryAdmissionImmutable` and `RejectedRetryDidNotMoveState` check the admission identity and rejection snapshot. Crash resets volatile retry observation; restart records the same captured commit. The required ref-crash retry trace is now **Crash → Restart → offered M0 → equal-ref retry → integration with M0**, not a pre-crash retry followed by restart. A rebinding mutant fails immutable admission. At most one differing offer and two matching offers around one crash keep retry exploration finite.

`NoSilentRemoteReplacement` checks true-base decisions, unchanged canonical main on conflict and remote-token retention on clean merge. `OriginCohortsSeparated` keeps known fresh work outside stale trees. Latest-generation settlement applies the server result before clearing an obligation; conflicts hand ownership to pending-conflict rules. The later-apply lane first settles generation 1, then defers still-sticky generation 2 under newer pre-apply M1 and a newer canonical target. It retains M0 and proposes from the newer applied parent/tree with M0 as explicit ancestor. `OldestBaseSurvivesLaterApply` and its successor-proposal witness challenge this branch; replacing the obligation with M1 fails the designated invariant.

Reachability retains pre-mutation deferral, gate-queued save, post-apply flush, expiry then drain, first/second captures, clean merge/conflict, inherited advance, sequential held fresh work and all four crash seams. Wrong C base, cleanup provenance loss, null retry and mixed fresh revert controls remain required, alongside the five review-added classification/rebinding/oldest-base controls. The wrong-base integration control independently fails `NoSilentRemoteReplacement` for a lost remote token.

The companion assumes crash-safe publication, protected Git closure, ordered M0/M1 ancestry and symbolic merge-validator results. It does not prove actual Git merge-base computation, tree/hierarchy assembly, parser/content merge algorithms, directory structural identity, real gate scheduling, filesystem durability, arbitrary editor timing or host reload. Repeated capture failure is abstracted by waiting ready with durable obligations. Conflict resolution remains delegated. The action map identifies existing Phase-2 code/test regression sites, not implementation conformance. The phase-2c fixes update the sync/persistence contracts within revision 36; the ADR and static allocation remain unchanged.

The stale-proposal companion also checks acknowledged P as the global authoring base, the per-path revision-62 rule for P's own stale cohort, and missing/already-contained fallbacks; atomic retirement-to-old-base horizon handover with a late buffer save; and drained no-diff local settlement with a fresh covering horizon, followed by expiry/drain before unpinning. Three bounded publication projections isolate these seams without multiplying the integration state space. The ordinary-retirement and no-op retire-before-horizon mutants violate `RetirementKeepsOldBase`; using P's older proposal base for the held fresh q revert when main re-changes q violates `KnownFreshRevertNotLost`. These projections assume validated durable identities and do not model accepted-record JSON parsing or the queue-clear crash seams, which have real-process regressions.

Revision 62 splits the acknowledged stale cohort per path. `stale-match` is a cohort path whose acknowledged target carries exactly P's bytes with no older independent evidence; its obligation advances to P. `stale` (target differs from P after a merge or `keep_server` resolution), `stale-older` (P's bytes but an older horizon or obligation overlaps the path) and `stale-remote-q` keep P's recorded base. `AckContinuation` derives a same-line continued edit from each kind's base, main and device bytes. `AckOwnContinuationNoFalseConflict` requires the matching path to merge the continued edit without conflict; `AckOlderEvidenceNotLost` requires the older-evidence path to surface a conflict rather than overwrite P's acknowledged bytes with an M0-derived late save. Keeping M0 on a matching path (`OlderBaseDiff`) fails the first invariant, the issue's self-conflict; advancing a differing or older-evidence path to P (`ReplaceOldBase`) fails the second. `fm001-stale-reach-ack-match` witnesses the advance. The projection models an acknowledgement as a durable settled acceptance; it does not model the accepted-record JSON or the case where a still-pending conflicted proposal is later resolved, which keeps every cohort path at its recorded base. The projection does not model actual byte comparison, tree OID listing or horizon bookkeeping; implementation compares per-path tree entries and has executable regressions. Revision 92 settles instead of advancing: a matching path's obligation is removed before the apply (retirement value `settled`), and the continued edit is ordinary work whose natural base is C, which carries P's bytes there. `stale-own-pair` is a match whose only overlapping evidence is a pending rename pair at a base between P's recorded base and P; it settles too (`fm001-stale-reach-ack-match` and `fm001-stale-reach-ack-own-pair` witness both settlements). `stale-rebased` carries P's bytes with no older evidence, but the path was re-based after P's capture: a live horizon (an apply or rebuild write, after which an editor still showing older bytes may save) or an obligation reclassified since the capture. Its device bytes may be such a late save derived from M0, so it keeps P's recorded base; `AckRebasedNotLost` requires a conflict rather than a clean merge of the late save over P's bytes, and settling every stale cohort path (`ClearAtCleanup`) fails it (`fm001-stale-negative-ack-settle-rebased`) as well as `AckServerChangeNotLost` for a differing path (`fm001-stale-negative-ack-settle-differing`).

Revision 93 adds the `footprint` projection for the touched footprint S of the apply of the device's own accepted commit P (M0 = P). `own-echo` is a note below a folder whose directory intent in the target is the echo of the device's own accepted folder change, already satisfied by the pre-apply folders, with C carrying P's bytes on the note: the apply changes nothing there and the user's edit during the pull derives from P. `foreign-write` is a note into which the apply writes another device's bytes while an editor still shows P's bytes; the edit is that editor's late save. A path in S is captured as a stale cohort at P, otherwise as ordinary work on C; after that first proposal is accepted the user edits again, and a horizon still live over the folder or note (`fpLive`) keeps the obligation at P. `FootprintOwnEchoNoFalseConflict` requires both own-echo proposals to merge without conflict; `FootprintForeignWriteNotLost` requires the late save to surface a conflict that keeps the other device's bytes. Counting every directory intent in S (`OlderBaseDiff`, the pre-revision-93 rule) fails the first (`fm001-stale-negative-footprint-satisfied-intent`), dropping a written path from S (`ReplaceOldBase`) fails the second (`fm001-stale-negative-footprint-write-untouched`), and `fm001-stale-reach-footprint-own-echo` witnesses the own-echo case with a live horizon. The projection does not model folder inventory, intent compaction or the race between the pre-apply inventory and the write; the directory preflight revalidates the target's explicit folders before writing, and the implementation has executable regressions.

Revision 99 adds the `cohort-folder` projection for the per-path settlement of the device's own acknowledged stale cohort P when P moved a note from n inside folder d to m outside it and its intent captured n, m and the folder d that the move left empty, all at P's recorded base B. The settled set is the largest set of eligible cohort paths (C carries P's entries at and under the path, no older or independent evidence, no re-base after the capture) that also contains every overlapping path of P's own unchanged capture; after the acknowledgement the user moves the note back to n and edits it, and the device proposes at C when no path of the note kept its obligation, else at the kept base. `own` is the single writer; `older-same` (an obligation on n at a base older than B), `other-cohort` (d's obligation is not P's unchanged capture) and `rebased` (a live horizon on d after the capture) make the device's n a possible late save of older bytes; `foreign-note` is another device's change to the note at m after P. `CohortFolderOwnMoveBackNoConflict` requires the own move back to merge, `CohortFolderDoubtNotLost` requires a late save to surface a conflict that keeps P's moved bytes, and `CohortFolderForeignNoteNotLost` requires the other device's change to survive. The pre-revision-99 rule (`OlderBaseDiff`: the cohort is P's changed files only and every overlapping obligation of another path is older evidence) fails the first (`fm001-stale-negative-cohort-folder-old-rule`), settling regardless of evidence (`ClearAtCleanup`) fails the second, settling a path C does not carry (`WrongBase`) fails the third, and `fm001-stale-reach-cohort-folder-own` witnesses the settlement of all three own paths. The projection does not model folder inventory or directory intents; the implementation has executable regressions in `tests/plugin-stale-proposal.test.ts`.

Revision 101 extends the `cohort-folder` projection with the move-in-and-back shape. Before P's capture the note at m was moved into folder d at n and straight back, and P changed m's bytes; the undone move left an obligation at B on n, which is absent at B, in P, in C and on disk. P's capture of d captures n with it, so n, d and m settle together; then the user moves the note from m into d at n and edits it. `in-out` is the single writer; `in-out-foreign` is another device's file written at n after P, so C differs from P under d. `CohortFolderOwnMoveBackNoConflict` now also requires `in-out` to merge, and `CohortFolderForeignNoteNotLost` requires the other device's file to survive. The pre-revision-101 capture (`MixFresh` in this projection: d's capture leaves n's obligation outside P's cohort, where it is evidence against d) fails the first (`fm001-stale-negative-cohort-folder-uncaptured-descendant`), and `fm001-stale-reach-cohort-folder-in-out` witnesses the settlement of n, d and m. Settling a path C does not carry (`WrongBase`) now fails `CohortFolderForeignNoteNotLost` first on `in-out-foreign`.

The held-P rebuild projection records P identity and fallback before mutation, keeps older independent evidence, and waits for acknowledgment before proposing continued same-line work at P (or its recorded root-policy successor). Crash/restart preserves that evidence. Rejection/conflict uses the recorded fallback, never advanced C. `HeldOwnEditNoFalseConflict` rejects acknowledged continuation proposed at pre-P M0; `NoSilentRemoteReplacement` rejects a newer fallback that silently overwrites remote work. These bounded symbolic own-edit/fallback checks do not prove parser, host filesystem or implementation conformance. Baselines (generated/distinct/depth): held 228/97/7; old-base mutant 32/22/4; newer-fallback mutant 29/20/4.

The isolated `held-repair` extension snapshots original pins in `PrepareOriginalPins` before any held or F5 fallback publication, choosing an older pin present or absent nondeterministically. `CorruptCompanion` loses path association but retains pins; `RepairCompanion` uses M0 when an older original pin exists, otherwise permitting P. A separate prior-held path durably publishes the M0 fallback in `HoldPDerived`, advances canonical to C while P stays queued (`AdvanceHeldCanonical`), and then corrupts/repairs with that fallback pin retained. This covers first corruption with/without older evidence and corruption after a prior canonical rebuild without conflating pre-publication and durable-held ordering. The required repair-horizon held-exemption mutant fails `HeldOlderWins` at `RepairCompanion` through `PrepareOriginalPins -> CorruptCompanion -> RepairCompanion`, not parsing or resource failure. The trace map uses current plugin method ranges; `PrepareOriginalPins` maps to the original-ref snapshot block in `rebuildFromServerMain`. This bounded extension assumes comparable validated ancestry; implementation ambiguity fails closed. Repair baselines (generated/distinct/depth): positive 614/261/11; exemption mutant 22/15/4.

### Unreadable journal containment companion (revision 72)

`OBTSApplyJournalHeal.tla` refines `OBTS-PER-JOURNAL-001` together with the preservation obligations of `OBTS-SAF-001`, `OBTS-SAF-002` and `OBTS-SAF-005`. It bounds one client, one apply, one affected path, at most one complete candidate bundle (matching or foreign), one crash, and corruption injectable at planning, recovery publication, file writing, verification and the committed tail. Values stand for exact content bytes. The active journal file is readable, unreadable or absent; the tear phase is model evidence, not something a reader could claim; and the apply identity is carried by the lock marker that is durable before the journal, with `TearLock` modelling that same marker lost in the no-fsync window, which reconstruction repairs because the reconstructed journal owns the window again (`ReconstructRepairsLock`). A carrier qualifies only while the window it names is still open: a completed apply can leave its stale-provenance horizon and its verified bundle behind (`PriorApplySettled`), and that residue may neither authorize reconstruction of the interrupted window nor veto its retirement. Journal replacement and removal are separate actions from discovery and pre-validation, so the containment order is checkable rather than assumed.

`QuarantineFirst` requires a copied, flushed, re-read and digest-verified quarantine before the active journal is replaced or removed. `BundleIdentityChecked` requires the selected bundle's apply identity to equal the durable carrier's. `PhaseFromEvidence` forces a reconstructed journal to the file-writing phase instead of the copy's claimed phase. `RetireNeedsProof` requires the no-visible-mutation proof: no candidate bundle of the interrupted window (a foreign or settled one neither authorizes nor blocks), local and coordination refs at their recorded prior values, no displaced pre-image, no mutated path and no pending applied acknowledgement. `RetireNeedsLock` requires the window's own readable lock identity, because the weaker carriers can still identify an interrupted apply for reconstruction but cannot prove which operation left the bytes behind. Reconstruction keeps the selected bundle identity so recovery does not publish a second bundle, re-derives the deferred set from durable evidence, and hands the apply to the existing byte classifier: recorded preflight bytes are written, target bytes or a verified displaced pre-image are completion, and anything else is preserved in a bundle and queued as local work. A bundle-less empty-directory intent is the named residual: it carries no bytes, may already have been applied without a bundle, and is re-observed by the full inventory that retirement requests. A failed quarantine barrier, a foreign-only candidate, an ambiguous identity and a reconstruction that does not validate all leave the unreadable journal in place as the block, from which only the user-triggered rebuild or reset path escapes, and only after quarantine.

The six required negative controls each own one invariant: removing the active journal without a verified quarantine fails `CorruptBytesPreserved`, reconstructing from a foreign bundle fails `ReconstructOnlyMatchingBundle`, accepting the lingering carrier of a settled earlier apply fails `ReconstructOnlyMatchingBundle` at `ReconstructJournal`, trusting the copied phase and its claimed step fails `NoLocalVersionLost` through the snapshot write it enables, retiring without the proof fails `NoRetireWithoutProof`, and retiring after the lock identity was torn fails `NoRetireWithoutLockIdentity` at `RetireJournal`. Reachability witnesses cover resume, retirement (with and without an unrelated earlier bundle present), block and the committed tail (refs and bytes already at target, a pending local edit preserved and queued, acknowledgement rebuilt). The companion assumes crash-safe publication, checksum-verified bundles and a durable apply carrier; it proves neither filesystem atomicity nor checksum, `DataAdapter`, or production behaviour, and a second loss inside the quarantine barrier is outside its assumptions. It is registered in `trace/transition-map.json` as `OBTSApplyJournalHeal`, mapping every `CompanionActions` entry to current plugin code ranges and `tests/plugin-apply-journal-heal.test.ts`; a static action-to-code map is design traceability, not runtime replay or implementation conformance.

TLC 2.19, one worker, fingerprint polynomial 0, 1 GiB heap. `REACHED` and `REJECTED` mean required invariant-counterexample witnesses, not unexpected failures. Measured generated/distinct/depth baselines and half-baseline floors are enforced in `checks.json`; configs are `configs/heal-*.cfg`.

| Check | Result | Generated | Distinct | Depth |
| --- | --- | ---: | ---: | ---: |
| `fm001-heal-safety` | PASS | 8,740 | 4,590 | 24 |
| `fm001-heal-liveness` | PASS | 8,740 | 4,590 | 24 |
| `fm001-heal-reach-resume` | REACHED | 1,133 | 769 | 11 |
| `fm001-heal-reach-retire` | REACHED | 541 | 377 | 9 |
| `fm001-heal-reach-block` | REACHED | 542 | 378 | 9 |
| `fm001-heal-reach-committed-tail` | REACHED | 8,269 | 4,464 | 21 |
| `fm001-heal-reach-retire-history` | REACHED | 1,010 | 686 | 10 |
| `fm001-heal-negative-no-quarantine` | REJECTED | 175 | 132 | 7 |
| `fm001-heal-negative-foreign-bundle` | REJECTED | 908 | 637 | 10 |
| `fm001-heal-negative-copy-phase` | REJECTED | 2,963 | 1,895 | 14 |
| `fm001-heal-negative-retire-unproven` | REJECTED | 1,134 | 770 | 11 |
| `fm001-heal-negative-settled-carrier` | REJECTED | 1,066 | 716 | 10 |
| `fm001-heal-negative-retire-torn-lock` | REJECTED | 846 | 583 | 10 |

### Apply-lock companion (revision 112)

`OBTSApplyLock.tla` refines `OBTS-PER-LOCK-001` for a phone or tablet app. Two plugin instances share one app process and its operation slot; `ReloadPlugin` puts the second one in place while the first keeps what it started. The bounds are two applies, one kill of the app, one lost journal and one foreign marker. The device starts synced, in the first setup of a new vault, or paired again with the refs of an earlier pairing. An apply takes the lock, publishes its journal and its bundle, writes, moves the two refs, records the state, writes the acknowledgement, archives its pre-images, removes the journal and releases the lock, and the kill may fall between any two of these steps. Desktop and headless clients clear no lock without a journal, so they are not modelled, and neither is a second program: that no such program syncs the folder of a mobile app is an assumption of the contract.

An operation resumes a journal or tries to clear a lock without one at its startup, then settles a pending acknowledgement and tries again. Only then does a lock that is left fail it, and only when it needs the lock: a setup whose main is recorded finishes, and an operation with nothing to apply ends. An operation can therefore meet the lock of a finished apply while its acknowledgement is still pending.

Clearing a lock is one step for every read, in the order of the implementation: no journal, no acknowledgement, marker, no pre-image, state, refs, bundles, marker again. The removal is a further step and removes whatever lock is there. Another instance can therefore act between any two reads and before the removal; only the slot prevents it. `NoLiveLockTaken` says that the removed lock never belongs to a running apply or to an unknown owner, `ClearedOnlySettled` that its apply changed nothing or finished, `NoPreimageAbandoned` that no pre-image loses the lock that explains it, and `NeverBlockedByAcknowledgement` that no operation fails on a lock while the acknowledgement that explains it is unsettled. Liveness says that without storage loss every such lock is cleared, except that of an apply whose target already was the recorded main, and that a setup whose apply is recorded finishes, also with a foreign marker or a lost journal. The model has no server main that moves in between; a setup that then needs another apply is outside it.

Each negative control removes one guard. `fm001-lock-negative-live-owner` ignores the slot: the instance loaded by an update finds the lock of the apply that the old instance is still preparing, every read of evidence passes, and `NoLiveLockTaken` fails at `RemoveOrphanLock`. `foreign-marker` accepts a marker of an unknown owner and fails the same invariant. `bundle` clears the lock of an apply that wrote one file and lost its journal, `refs` that of an apply that moved a ref, and `unchanged-target` that of an interrupted rebuild whose bundle names the recorded main; each fails `ClearedOnlySettled`. `setup-without-bundle` lets a setup apply move the refs without a bundle and fails it too, so the rule for a device paired again depends on that bundle. `displaced` fails `NoPreimageAbandoned`. `before-acknowledgement` checks the lock before it settles the acknowledgement: an app killed between the journal removal and the lock release of its first setup apply then blocks at every restart, and `NeverBlockedByAcknowledgement` fails. With that order neither liveness property holds.

The companion proves no filesystem, adapter or platform property and is not runtime conformance. The static action map is `OBTSApplyLock` in `trace/transition-map.json`; the executable evidence is `tests/plugin-apply-journal-heal.test.ts`.

TLC 2.19, one worker, fingerprint polynomial 0, 1 GiB heap; configs are `configs/lock-*.cfg`.

| Check | Result | Generated | Distinct | Depth |
| --- | --- | ---: | ---: | ---: |
| `fm001-lock-setup-liveness` | PASS | 161,346 | 62,021 | 67 |
| `fm001-lock-safety` | PASS | 161,346 | 62,021 | 67 |
| `fm001-lock-liveness` | PASS | 46,371 | 17,306 | 66 |
| `fm001-lock-reach-untouched-cleared` | REACHED | 25,787 | 9,969 | 28 |
| `fm001-lock-reach-paired-again-cleared` | REACHED | 30,439 | 11,628 | 30 |
| `fm001-lock-reach-finished-cleared` | REACHED | 27,475 | 10,581 | 29 |
| `fm001-lock-reach-unfinished-blocked` | REACHED | 43,557 | 17,849 | 28 |
| `fm001-lock-negative-live-owner` | REJECTED | 36,465 | 13,333 | 17 |
| `fm001-lock-negative-foreign-marker` | REJECTED | 4,363 | 1,908 | 13 |
| `fm001-lock-negative-bundle` | REJECTED | 21,908 | 9,160 | 21 |
| `fm001-lock-negative-refs` | REJECTED | 21,476 | 8,980 | 21 |
| `fm001-lock-negative-unchanged-target` | REJECTED | 21,908 | 9,160 | 21 |
| `fm001-lock-negative-setup-without-bundle` | REJECTED | 40,399 | 16,683 | 21 |
| `fm001-lock-negative-displaced` | REJECTED | 34,717 | 14,271 | 25 |
| `fm001-lock-negative-before-acknowledgement` | REJECTED | 14,907 | 5,949 | 21 |

### Revision-36 companion TLC evidence

TLC 2.19, one worker, fingerprint polynomial 0, 1 GiB heap. `REACHED` and `REJECTED` mean required invariant-counterexample witnesses, not unexpected failures. Measured generated/distinct/depth baselines and half-baseline floors are enforced in `checks.json`.

| Check | Result | Generated | Distinct | Depth |
| --- | --- | ---: | ---: | ---: |
| `fm001-in-place-safety` | PASS | 548 | 411 | 23 |
| `fm001-in-place-liveness` | PASS | 548 | 411 | 23 |
| `fm001-in-place-reach-old` | REACHED | 91 | 71 | 10 |
| `fm001-in-place-reach-target` | REACHED | 134 | 110 | 12 |
| `fm001-in-place-reach-unknown` | REACHED | 107 | 85 | 11 |
| `fm001-in-place-negative-non-atomic` | REJECTED | 87 | 66 | 10 |
| `fm001-in-place-delete-safety` | PASS | 522 | 393 | 23 |
| `fm001-in-place-negative-external` | REJECTED | 87 | 67 | 10 |
| `fm001-in-place-delete-negative-gate-off` | REJECTED | 86 | 65 | 10 |
| `fm001-in-place-delete-negative-external` | REJECTED | 86 | 66 | 10 |
| `fm001-in-place-delete-liveness` | PASS | 522 | 393 | 23 |
| `fm001-in-place-reach-gate-crash` | REACHED | 67 | 53 | 9 |
| `fm001-in-place-reach-delete-seam` | REACHED | 66 | 52 | 9 |
| `fm001-stale-disjoint` | PASS | 93,810 | 52,872 | 36 |
| `fm001-stale-overlap` | PASS | 23,412 | 12,912 | 24 |
| `fm001-stale-binary` | PASS | 23,412 | 12,912 | 24 |
| `fm001-stale-delete` | PASS | 23,412 | 12,912 | 24 |
| `fm001-stale-identical` | PASS | 93,810 | 52,872 | 36 |
| `fm001-stale-reach-disjoint-merge` | REACHED | 475 | 303 | 9 |
| `fm001-stale-reach-overlapping-conflict` | REACHED | 475 | 303 | 9 |
| `fm001-stale-reach-sticky-second-edit` | REACHED | 94 | 48 | 6 |
| `fm001-stale-reach-pre-mutation-save` | REACHED | 2 | 2 | 2 |
| `fm001-stale-reach-gate-queued-save` | REACHED | 5 | 5 | 3 |
| `fm001-stale-reach-post-apply-flush` | REACHED | 7 | 6 | 3 |
| `fm001-stale-reach-commit-crash` | REACHED | 97 | 51 | 6 |
| `fm001-stale-reach-queue-crash` | REACHED | 172 | 98 | 7 |
| `fm001-stale-reach-cleanup-crash` | REACHED | 289 | 177 | 8 |
| `fm001-stale-reach-device-ref-retry` | REACHED | 3,329 | 2,257 | 13 |
| `fm001-stale-reach-horizon-drain` | REACHED | 71 | 38 | 5 |
| `fm001-stale-reach-sequential-fresh-revert` | REACHED | 7,173 | 4,724 | 15 |
| `fm001-stale-reach-latest-sticky-settlement` | REACHED | 24,120 | 14,397 | 19 |
| `fm001-stale-reach-inherited-canonical` | REACHED | 758 | 496 | 10 |
| `fm001-stale-negative-base-c` | REJECTED | 14 | 11 | 4 |
| `fm001-stale-negative-cleanup-provenance` | REJECTED | 95 | 49 | 6 |
| `fm001-stale-negative-retry-null` | REJECTED | 761 | 498 | 10 |
| `fm001-stale-negative-mixed-fresh-revert` | REJECTED | 244 | 146 | 8 |
| `fm001-stale-negative-silent-replacement` | REJECTED | 475 | 302 | 9 |
| `fm001-stale-reach-untouched-fresh` | REACHED | 1,930 | 1,310 | 12 |
| `fm001-stale-reach-different-retry-base` | REACHED | 764 | 500 | 10 |
| `fm001-stale-reach-active-horizon-restart` | REACHED | 97 | 51 | 6 |
| `fm001-stale-mixed-binary` | PASS | 93,810 | 52,872 | 36 |
| `fm001-stale-mixed-delete` | PASS | 93,810 | 52,872 | 36 |
| `fm001-stale-later-apply` | PASS | 163,416 | 91,512 | 37 |
| `fm001-stale-reach-mixed-binary` | REACHED | 475 | 303 | 9 |
| `fm001-stale-reach-mixed-delete` | REACHED | 475 | 303 | 9 |
| `fm001-stale-reach-later-apply-oldest-base` | REACHED | 26,850 | 15,974 | 19 |
| `fm001-stale-reach-rejected-then-same-base` | REACHED | 3,316 | 2,251 | 13 |
| `fm001-stale-negative-older-base-diff` | REJECTED | 475 | 303 | 9 |
| `fm001-stale-negative-older-base-false-conflict` | REJECTED | 758 | 496 | 10 |
| `fm001-stale-negative-all-or-nothing-identity` | REJECTED | 475 | 303 | 9 |
| `fm001-stale-negative-rebind-retry` | REJECTED | 764 | 500 | 10 |
| `fm001-stale-negative-replace-oldest-base` | REJECTED | 1,974 | 1,339 | 12 |

| `fm001-stale-handover` | PASS | 8 | 3 | 3 |
| `fm001-stale-ack` | PASS | 29 | 10 | 2 |
| `fm001-stale-noop` | PASS | 26 | 9 | 6 |
| `fm001-stale-negative-noop-retire-first` | REJECTED | 6 | 3 | 3 |
| `fm001-stale-negative-retire-first` | REJECTED | 5 | 3 | 3 |
| `fm001-stale-reach-retirement-save` | REACHED | 5 | 3 | 3 |
| `fm001-stale-reach-noop` | REACHED | 3 | 2 | 2 |
| `fm001-stale-reach-ack` | REACHED | 3 | 2 | 2 |
| `fm001-stale-reach-ack-match` | REACHED | 4 | 3 | 2 |
| `fm001-stale-reach-ack-own-pair` | REACHED | 5 | 4 | 2 |
| `fm001-stale-negative-noncohort-base` | REJECTED | 9 | 8 | 2 |
| `fm001-stale-negative-ack-match-old-base` | REJECTED | 4 | 3 | 2 |
| `fm001-stale-negative-ack-older-evidence` | REJECTED | 7 | 6 | 2 |
| `fm001-stale-negative-ack-settle-differing` | REJECTED | 6 | 5 | 2 |
| `fm001-stale-negative-ack-settle-rebased` | REJECTED | 8 | 7 | 2 |
| `fm001-stale-footprint` | PASS | 14 | 5 | 2 |
| `fm001-stale-reach-footprint-own-echo` | REACHED | 5 | 4 | 2 |
| `fm001-stale-negative-footprint-satisfied-intent` | REJECTED | 5 | 4 | 2 |
| `fm001-stale-negative-footprint-write-untouched` | REJECTED | 4 | 3 | 2 |
| `fm001-stale-cohort-folder` | PASS | 23 | 8 | 2 |
| `fm001-stale-reach-cohort-folder-own` | REACHED | 5 | 4 | 2 |
| `fm001-stale-reach-cohort-folder-in-out` | REACHED | 3 | 2 | 2 |
| `fm001-stale-negative-cohort-folder-old-rule` | REJECTED | 3 | 2 | 2 |
| `fm001-stale-negative-cohort-folder-ignore-evidence` | REJECTED | 6 | 5 | 2 |
| `fm001-stale-negative-cohort-folder-ignore-carried` | REJECTED | 4 | 3 | 2 |
| `fm001-stale-negative-cohort-folder-uncaptured-descendant` | REJECTED | 3 | 2 | 2 |
| `fm001-stale-held` | PASS | 228 | 97 | 7 |
| `fm001-stale-negative-held-old-base` | REJECTED | 32 | 22 | 4 |
| `fm001-stale-negative-held-new-fallback` | REJECTED | 29 | 20 | 4 |
| `fm001-stale-held-repair` | PASS | 614 | 261 | 11 |
| `fm001-stale-negative-held-repair-exemption` | REJECTED | 22 | 15 | 4 |

### Own-lineage base claim companion (revision 105)

`OBTSOwnLineageClaim.tla` checks OBTS-SYNC-OWN-001 and the two records of OBTS-PER-OWN-001 on one path p whose content is a set of tokens. Device d is the writer under test; device a fast-forwards main, adding a token or deleting one once; the owner resolves conflicts (`use_device`, `keep_server`, `keep_both`) and restores p from history. The server keeps today's three-way decision from the claimed base. The client first picks a base the way the stale-provenance records may (`adversarial`: any entry no newer than the true origin of the bytes), then the decision replaces it with `local_main` when (a) every entry in between that changes p is an own upload integrated unchanged and (b) and (c) hold. Client mechanisms are a stale editor buffer after a plugin write, a second local program writing under it, a retained pull target applied while the own upload is in conflict, and a rebuild that keeps the bytes of a queued upload. `AckDefer` is the clean check of OBTS-SYNC-ACK-001, `CatchupM0` the catch-up's M0 cap.

`RecordLife` names what condition (b) reads. The accepted rule is `horizoncap`: no live horizon of a plugin write (`d.wrec`), and every own upload in range was captured on a parent containing the last plugin write into p (`d.wtgt`, the last-write record) while no such horizon was live (`sClean`, the capture record). `ClaimMovesHeld` moves the records that held B to the claimed T (`d.floor`); a later plugin write or a save from a stale buffer clears it, and an own upload accepted unchanged settles it. A proposal whose base is newer than its bytes' true origin, by a claim or by a moved record, counts as decided by the rule (`ruled`), so `NoSilentLossByRule` covers both. `RecordLost` stands for a crash between a write and both of its records; under the horizon lifetimes a crash also reloads the editor.

Checked properties: `SingleWriterNeverConflicts` (rule 1: with device a never changing p and no restore, no proposal conflicts), `SingleWriterDeletionsLand`, `SingleWriterNoObtsWrite`, `NoSilentLoss` (rule 2: no token leaves main without a conflict unless d deleted it on purpose), `NoSilentLossByRule` (the same, for proposals the rule decided), `NoUnseenForeignRemoval` (no proposal of d removes a token of device a that d never had). At five main entries `NoSilentLoss` also fails for today's older base claims alone, without the rule (a token another device re-added is dropped by a later merge), which is why the five-entry controls use `NoSilentLossByRule`.

| Check | Setting | Result |
| --- | --- | --- |
| `fm001-own-lineage-single-writer` | a never changes p, stale buffer, second writer, retained target, 4 entries | PASS: `NoSilentLoss`, `NoSilentLossByRule`, `SingleWriterNeverConflicts`, `SingleWriterDeletionsLand`, `SingleWriterNoObtsWrite` |
| `fm001-own-lineage-single-writer-deep` | the same, 6 entries, 3 tokens of d | PASS: `NoSilentLoss`, `NoSilentLossByRule`, `SingleWriterNeverConflicts` |
| `fm001-own-lineage-two-device` | two devices, every mechanism, one restore, 4 entries | PASS: `NoSilentLoss`, `NoSilentLossByRule`, `NoUnseenForeignRemoval`, `SingleWriterNeverConflicts` |
| `fm001-own-lineage-reach-claim` | single writer | REACHED: a claim of `local_main` whose content differs from B's |
| `fm001-own-lineage-reach-ordinary-after-claim` | single writer | REACHED: after such a claim, the next proposal takes `local_main` without a claim |
| `fm001-own-lineage-negative-today-records` | two devices, 5 entries, no restore, today's horizon (`horizon`) without the last-write and capture records and without the M0 cap | REJECTED `NoSilentLossByRule`: a catch-up pass writes another device's older entry over P's path, the horizon elapses once no editor is stale, and the claim drops P's text |
| `fm001-own-lineage-negative-record-lost` | two devices, 5 entries, no restore, no M0 cap, a write record that never ends (`never`) but may be lost in a crash | REJECTED `NoSilentLossByRule`: the write record is lost, and the claim drops P's text |

Evidence that is not part of the suite (TLC 2.19, one worker, fingerprint polynomial 0, the model before `ClaimMovesHeld` was added, so without the floor): with two devices at 5 main entries and no restore, `horizoncap` passes `NoSilentLossByRule` without the M0 cap (27,407,119 distinct states) and with it (28,771,630 distinct states, also `NoUnseenForeignRemoval`). The same run with lost records was stopped after 45 minutes without a violation, so it is not a result. With the M0 cap, today's horizon fails at 5 entries in 15 states (trace K: an own upload captured while an editor still held pre-write bytes, then a stale save drops a second local writer's text), 3,587,462 distinct states, too large for the suite.

The model has one path, so renames, the paths S of a proposal and the pruning of the records are argued in the contracts, not checked. Crash and restart are a lost record, not a step. Folders are outside the model: condition (d) of OBTS-SYNC-OWN-001 keeps the base for a folder whose own state the device cannot prove, and executable controls cover it (`tests/plugin-stale-directory-obligation.test.ts`, the folder describes of `tests/plugin-stale-proposal.test.ts`).

### Known omissions

The pilot does not cover directories, multiple paths, write concurrency, editor-buffer capture, Git object structure, network/server acknowledgement, byte/checksum implementation, mobile lifecycle, process kill, power loss, filesystem semantics, or competing client instances; corrupted finalized bundles are covered only by the bounded revision-72 heal companion, which likewise proves neither filesystem atomicity, checksum implementation, `DataAdapter` behaviour nor production conformance. The companion adds the bounded compare/write interleaving and one symbolic interrupted write, not a proof of byte-level storage atomicity. Those require executable fault tests and platform evidence; a green TLC result makes no claim about them.

## OBTS-FM-013: Managed Headless Ownership And Maintenance Failure

| Field | Value |
| --- | --- |
| Status | Focused bounded model |
| Architecture revision | 45 |
| Refined contracts | `OBTS-SYNC-ACK-001`, `OBTS-SYNC-STALE-001` |
| Specification / configuration | `OBTSManagedHeadlessOwnership.tla`, `OBTSManagedHeadlessOwnership.cfg` |
| Executable check | `npm run test:formal:headless-ownership` |

The bounded companion uses two competing actors and at most two launches. It covers process-lock ownership surviving supervisor death, descendants retaining ownership after leader exit, explicit owned-process-group termination before lock release/relaunch, generation-bound stale-marker reconciliation after a replacement launch, same-generation contention, unknown-marker preservation, delayed old-owner cleanup against a replacement marker, and truthful catch-up reporting. Its status projection distinguishes progressing work from blocked preserved edits, constrains guidance to fixed redacted category/action values, and requires no active apply lock after the maintenance failure is published. The model deliberately does not claim preservation of general ref/queue/evidence publication histories; that remains an executable-test obligation. Mandatory mutants challenge duplicate owners, same-generation reclamation, deleting a replacement marker, unknown-marker reclamation, supervisor-death release, leader reaping while a descendant remains, report mutation, and duplicate events. It abstracts Linux group signaling and flock implementation; executable process tests must establish containment, lock release, and descriptor/inode behavior. Supported managed commands must not daemonize or escape their process group. No cross-host/network-filesystem or external-writer guarantees are modeled.

## OBTS-FM-015: Durable Operation-History Handoff

| Field | Value |
| --- | --- |
| Status | Focused bounded model |
| Architecture revision | 52 |
| Refined contracts | `OBTS-PER-HIST-001`, `OBTS-PER-OP-001`, `OBTS-SYNC-IMM-001`, `OBTS-PER-DEL-001` |
| Specification / configuration | `OBTSOperationHistory.tla`, `OBTSOperationHistory.cfg`, nine negative-control and nine reachability configs |
| Executable check | `npm run test:formal:operation-history` |

The two-row bounded model carries complete symbolic operation payloads: distinct attempt hashes, absent versus explicit-null bases, rename and directory evidence, outcome/status, and stable sequence. It checks earliest attempt binding across hot/cold placement, bound-base preference, descriptor-first transfer, parent/target generation recovery, pending-merge hot ownership until settlement, schema initialization with all rows hot, missing/foreign/ahead/behind/source-mismatched restore behavior, verified-only lookup/archive admission, and deletion erasure. Nine required controls violate exact evidence preservation, earliest binding, restore/source fail-closed behavior, no-resurrection, or verified admission/lookup. Nine reachability checks cover initialization, both interrupted-handoff recovery branches, foreign/missing/ahead/behind restore blocks, and deletion.

Latest bounded TLC evidence (TLC 2.19, one worker): positive 283 generated / 178 distinct / depth 13; every negative control produced its required counterexample; all nine reachability witnesses were reached. This is design evidence only. It does not prove SQLite/fsync/canonical-JSON correctness, owner lifetime, filesystem barriers, backup behavior, or implementation conformance; these remain executable fault-injection and integration obligations.

## OBTS-FM-016: Dashboard Protocols

| Field | Value |
| --- | --- |
| Status | Focused bounded model |
| Architecture revision | 55 (vault-creation readiness companion: 57) |
| Refined contracts | `OBTS-DASH-HEALTH-001`, `OBTS-DASH-STREAM-001`, `OBTS-SEC-SESSION-001`, `OBTS-SEC-STREAM-001`, `OBTS-PER-DEV-DEL-001`, `OBTS-PER-READY-001` |
| Specifications | `OBTSDashboardProtocols.tla`, `OBTSDeviceRemoval.tla`, `OBTSVaultCreationReadiness.tla` |
| Executable check | `npm run test:formal:dashboard-protocols` |

The dashboard protocol model bounds one owner stream, one commit revision, one in-flight refresh, two logical time steps, two sampler slots, and at most two liveness writes. It counts active samplers and enforces the one-sampler bound; a mutation deliberately overlaps samples. Session writes retain the prior timestamp and require a full logical minute between successive writes; a mutation bypasses that guard. Each refresh captures its starting committed revision and completion publishes only that revision; reconnect sets a refresh obligation without claiming newer data. Mutations challenge stale-health projection, sampler overlap, liveness throttle, precommit notification, response-freshness fabrication, lost trailing refresh, and owner leakage. Staleness and minute are each scaled to one logical time unit; the model does not prove wall-clock scheduling, actual fsck cost, timer cancellation, session cryptography, SSE framing/transport limits, subscriber caps, real metadata commit hooks, frontend generation enforcement, or every notification classification.

The device-removal companion bounds one device/ref, one canonical OID, one other-device ref, one pre-intent admitted/detached work item, one conflict and one prepared operation, two attempt generations, and one crash after ref deletion. Covered and unmerged modes are explored separately. A detached operation may complete after intent and alter the ref or create a conflict; an advanced ref requires a new durable attempt generation with a newly captured immutable expected OID. Removal checks actual/expected OID equality, durable intent, drain, conflict/prepared/unmerged gates and owner scope before deleting. Credential/replay cleanup and transfer/diagnostic residue cleanup are separate durable steps before row/completion publication. Crash clears volatile barrier/readiness; restart must restore the barrier before readiness, then resumes after ref deletion. Mutations target wrong CAS, missing intent, skipped drain/conflict/prepared/unmerged gates, early completion, changed canonical/other-device state and owner leakage. Reachability requires covered success, explicit-discard success, intent rebase after callback ref advance, and restart after ref deletion. Symbolic equality is not a proof of actual Git CAS/fsync, strict absent-vs-error ref lookup, filesystem durability, callback/lock ownership, whole-vault deletion arbitration, residue/path safety, or implementation conformance; real fault-injection and integration tests remain required.

The vault-creation readiness companion (`OBTS-PER-READY-001`) bounds one creation racing one readiness check. Creation reserves the vault ID, initializes the repository through a partial and a complete step, commits the vault row and only then releases; it may instead fail at any step before the commit. The check snapshots metadata, enumerates the repository, and concludes against metadata read after the enumeration. Invariants require that a readiness failure names only a repository whose creation failed, and that a repository already orphaned when the check starts is never reported ready. Reachability requires a skipped reserved creation, a commit rescued by the post-enumeration metadata read, and a detected failed-creation orphan. Mutations remove the reservation, the enumeration skip or the post-enumeration read, release before commit, leak a failed creation's reservation, or ignore unknown repositories. The model does not prove filesystem enumeration order, process-local reservation lifetime across restarts, or implementation conformance; deterministic readiness/creation interleaving tests remain required.

These bounded transitions are design evidence only. Protocol decisions, omissions and the implementation/regression mapping are recorded in ADR 0020; conformance of the production seams rests on the executable tests listed there, not on this model.

## OBTS-FM-017: Platform Filename Restrictions And Name Repair

| Field | Value |
| --- | --- |
| Status | Focused bounded model |
| Architecture revision | 58 |
| Refined contracts | `OBTS-SYNC-NAME-001`, `OBTS-DASH-NAME-001`, `OBTS-PER-OP-001` |
| Specification | `OBTSNamePortability.tla` |
| Executable check | `npm run test:formal:name-portability` |

The model bounds one restricted (Android) device that has never applied a target, two canonical trees containing unrepresentable paths (the original and one concurrent ordinary advance), one dashboard repair operation, and one crash after the repair ref moves. The device evaluates the whole target before any local effect: an unrepresentable target leaves files, refs and journal untouched and yields the retryable block, while a portable target applies. Repair preview captures main; prepare requires the previewed main to still be current under the lock and pins the deterministic candidate; the ref moves by compare-and-swap and restart recovery commits only the exact pinned tree. Safety requires no journal or partial write for an unportable target, applied mains to be portable, blocked state to be untouched, prepared repair to be current and pinned, and a committed repair to leave main portable. Under weak fairness of device retry and repair steps the device converges to the repaired main. A reachability check proves the block path is exercised. Mutations write before checking (`UnportableTargetNeverJournaled`), trust a stale review (`PreparedRepairCurrent`), and produce a colliding mapping (`RepairedMainPortable`). Characters, case folding, collision suffixes and link rewriting are symbolic; implementation regressions cover them.

## OBTS-FM-012: Bridge Write Admission

| Field | Value |
| --- | --- |
| Status | Focused bounded model |
| Architecture revision | 42 |
| Refined contracts | `OBTS-BRG-WRITE-001`, `OBTS-BRG-READ-001` |
| Specification / configurations | `OBTSBridgeWriteAdmission.tla`, `configs/write-admission-*.cfg` |
| Checker | `npm run test:formal:bridge-read` |

The companion bounds one foreground writer across service then headless mutex admission with one deadline, permits a read while queued, and revalidates the revision at ownership. Success liveness assumes maintenance releases before the deadline; it is not satisfied merely because no writer is queued initially. Eleven checks cover four positive cases, five mandatory success/read/timeout/cancel/stale witnesses and unsafe-write/healthy-child-cancellation controls. TLC generated/distinct/depth positive baselines are success 17/13/7, timeout 78/47/7, stale 177/99/9 and cancel 141/71/7; both negative controls produce their exact invariant/witness at depth 2. The checker bounds subprocess time, heap, state/depth, isolates metadirs, and supports the pinned CI JAR. This model does not prove multiple-writer FIFO, wall-clock timing, protocol-in-flight cancellation or runtime lock implementation; executable tests cover second-writer and real mutex behavior. FM011 remains architecture-stage at revision 40 with its original 14 checks unchanged.

## OBTS-FM-010: Upload Checkpoint Handoff

| Field | Value |
| --- | --- |
| Status | Accepted bounded model |
| Architecture revision | 39 |
| Refined contracts | `OBTS-SYNC-IMM-001`, `OBTS-PER-CLIENT-001`, local publication |
| Specification / configuration | `OBTSUploadCheckpointRecovery.tla`, `OBTSUploadCheckpointRecovery.cfg` |
| Executable check | `node scripts/check-upload-recovery-model.mjs` (also selected by `test:formal:client-state`) |
| Implementation / regression | `recoverUploadCheckpointIfNeeded`, `settleUploadCheckpointHandoff`; `tests/plugin-upload-recovery.test.ts` |

The bounded model starts with either a matching or already-replaced queue. It checks protected old/base and successor evidence, watcher hints, fresh replay of the same target/base, real integration results, and restart after queue publication. Device-ref movement can precede integration and cannot authorize a fabricated result. Processing must complete before settlement; missing/expired/open/rejected sessions replay through a real server result without cancellation. Eight negative controls independently remove protection, retire early, lose successor/hints, rebind either base, infer acceptance from the ref, or forget a published settlement.

The runner requires nontrivial state/depth counts and each negative control's exact invariant failure. Safety explores 604 distinct states at depth 9. It abstracts authenticated server responses, Git closure and atomic filesystem publication; executable real-server and fault tests cover those boundaries. It does not prove filesystem power-loss durability, mobile lifecycle behavior, conflict-review internals, or unbounded liveness.

## OBTS-FM-002: Composed Distributed Synchronization

| Field | Value |
| --- | --- |
| Status | Accepted bounded composed model |
| Architecture revision | 32 |
| Refined contracts | `OBTS-SAF-001` through `OBTS-SAF-006`, `OBTS-SAF-010`, `OBTS-SYNC-IMM-001`, `OBTS-SYNC-IGN-001`, `OBTS-SYNC-ACK-001`, `OBTS-PER-OP-001`, `OBTS-PER-CLIENT-001`, `OBTS-BRG-PROJ-001` |
| Root specification | `OBTSDistributedSync.tla` |
| Check matrix | `checks.json` (revision-36 matrix retains all 115 previous checks and adds bounded gate/provenance checks; revision 47 adds ten delta-companion checks, revision 48 adds seven main-advance checks, revision 63 adds eight directory-checkpoint checks, revision 94 adds five delta-companion clean-reference checks, revision 97 adds three folder-apply checks, revision 98 adds three delta-companion catch-up checks and revision 104 retires one delta-companion negative control and adds three negative controls and one witness for the rebuild that keeps a queued commit's bytes; exact required IDs and measured baselines are machine-readable) |
| Static transition map / future trace schema | `trace/transition-map.json`, `trace/trace-schema.json` |
| Delta companion / revision | `OBTSDeltaApply.tla`, revision 104; change-proportional apply and capture (`OBTS-SYNC-DELTA-001`), the preflight clean reference of an accepted own commit (`OBTS-SYNC-ACK-001`) and the rebuild that keeps a queued commit's bytes (Recovery And Rebuild) |
| Main identity companion / revision | `OBTSMainAdvance.tla`, revision 48; exact parent/tree guard and durable target reuse (`OBTS-SYNC-IMM-001`, `OBTS-PER-OP-001`) |
| Directory retention companion / revision | `OBTSDirectoryCheckpoint.tla`, revision 63; pinned historical directory snapshots survive event retention (`OBTS-SYNC-DIR-001`, `OBTS-SAF-009`) |
| Folder apply companion / revision | `OBTSFolderApply.tla`, revision 103; an apply never brings back a folder the user deleted, before it planned or while it runs, a pending create intent never outlives its folder, and another device's folder changes and notes still arrive (`OBTS-SYNC-DIR-002`, `OBTS-SAF-006`) |
| Executable check | `npm run test:formal` |

`OBTSDistributedSync.tla` is the sole composed `Init`, `CoreNext`/`Next`, safety, and liveness authority. Every positive scenario uses the same composed transition relation; scenario constants and guards bound edits, messages, faults, and their meaningful causal seams without state constraints or scenario-specific action whitelists. The composition always contains Plugin1, Plugin2, Bridge Node, Rust Bridge write/projection, server proposal/classification/CAS/conflict/recovery, client apply/ack, directory, and bounded request/reply bag actions. Focused reachability configurations prove claimed triggers rather than relying on one explosive scenario to establish all coverage.

### Durable state and abstraction boundary

- Canonical content is a per-path finite tree. Clean disjoint proposals union their path versions, while same-path divergence enters conflict metadata and three separately durable protection refs.
- Observation and watcher hints are not capture. `ghost.captured` advances only after local Git and coordination publication; restart classifies durable journal, roots, queue/ref, and visible facts as resume, roll-forward, or block.
- Immutable attempts include target, expected device ref, base, directory proposal, object plan, attempt ID, and transfer ID. Bounded message bags permit delay, duplication, request/reply loss, stable retry/query, server idempotence, and reply loss after durable outcome.
- Device/main CAS preparation, side effect, observed old/target/foreign/uncertain reading, and metadata commit are independent. Recovery classifies the durable ref reading rather than trusting an operation phase.
- Directory proposal/intent identity, generation, acknowledged main/event baseline, prepared/committed result, event identity, and target local deletion are journaled. Physical deletion requires a committed canonical tombstone plus identity and emptiness revalidation.
- Projection separately verifies manifest, base, and path OIDs, writes complete derived rows, then publishes the cursor/readiness. Failure retains the prior cursor; PostgreSQL never preserves or repairs client state. The model abstracts commit ancestry and the choice of incremental versus complete inventory at base verification: a non-ancestor cursor uses the complete inventory and the same row-verification/publication ordering, but selection and audit retention specifically across this divergence/rebuild path are not modeled or claimed; FM002 and FM003 retain their separate symbolic audit-retention checks.

Local apply state projects non-vacuously through `modules/OBTSApplyRefinement.tla`; `fm002-apply-refinement` is a positive projection check and `fm002-reach-apply-refinement` proves durable coordination is reachable. This remains a state projection, not a claimed full temporal refinement. Accepted `OBTS-FM-001` continues to run independently with its safety, liveness, and four original controls.

### Check matrix and assumptions

The required matrix contains the original six FM-001 checks plus the revision-36 gate/provenance companion checks; seven FM-002 positive safety checks; four separately fair liveness checks; twenty-one trigger/action reachability checks; and sixteen distributed negative controls. Revision 15 adds four positive root-policy safety checks, nine non-vacuity witnesses, and nine independent negative controls. Revision 17 adds the acknowledgement-evidence reach and negative checks above. Revision 27 adds five directory-baseline safety checks, five progress/reconstruction witnesses, and four negative controls for the exact-cursor block, unsafe rebase, missing history, and mislabeled historical snapshot. Revision 32 adds four legacy-retirement witnesses, a full positive safety exploration, ten additional witnesses for queue changes, transfer outcomes, uploads, and restart, and three single-fault negative controls. Removing or retyping any required check fails validation. Accepted architecture status requires zero candidate counterexamples and all required positives.

Liveness is conditional on bounded edits/crashes, eventual restart, retry/delivery, and no permanent storage failure. Fairness is attached to the concrete action/actor sequence for proposal/result consumption, Rust write to Node capture, server restart/recovery, and main event to durable apply/server acknowledgement. Each obligation has a separate reachable-trigger check; there is no broad fairness disjunction.

The safety bounds include two same-path plugin edits; two disjoint Plugin1/Bridge paths; meaningful client/server/Rust crash seams; and at most two symbolic message copies. The all-actors bound retains every claimed interaction but causally orders the three proposals and bounds each crash/network fault to one relevant seam. Equal, covered, and divergent classifications are independently reachable; divergence never moves the device ref.

### Root `.gitignore` policy bound (revision 15)

The composed `SafetySpec` retains all prior actors and actions. In `root-ignore`, `PathB` is the root `.gitignore` and `PathA` is one tracked note newly matched by it. `empty` and `exclude-a` stand for exact policy-byte/blob identities, **not** an implementation of Git matching. Plugin1 changes and captures the root policy, then persists an immutable attempt containing that policy; the server checks the symbolic policy identity against its proposed commit and rejects a candidate retaining excluded `PathA` with a durable attempt outcome. Canonical integration removes only the current `PathA` tree entry and retains the old `BaseVersion` in `mainHistory` and local Git. Plugin2 starts incapable and can observe/capture/queue an offline local edit but cannot pull/ack or submit a request until it explicitly upgrades; apply pins the event policy in its journal and skips mutation/displacement of the local-only path. A stale Plugin2 proposal under `empty` enters protected review rather than moving the ref. The Bridge projection pins the policy, removes `PathA` from current derived rows before cursor publication, and retains audit. Bridge local writes remain permitted regardless of the policy and retain their visible bytes; capture omits an ignored path from a candidate tree. In `root-ignore-bridge-race`, a Bridge write starts before policy integration and finishes afterward; the local write survives, while the excluded version cannot enter the current candidate tree or derived rows. A negative control discards the ignored local write and violates preservation. The separate `root-ignore-invalid` bound proposes a policy-bearing tree that still contains `PathA`; rejection remains queryable and cannot move canonical content. Negative controls break each of these independent boundaries.

`root-ignore-legacy` begins with a **pre-existing** root policy byte identity `exclude-a` and a canonical tree that still contains the matched tracked `PathA`; `policyActive = FALSE` marks this historical state, not a valid newly admitted tree. All pull/ack and proposal activity remains closed until `ActivateLegacyPolicy` reconciles the current tree forward and emits a policy-bound event; the old content remains rooted. The mutant that enables policy without reconciliation violates the current-tree invariant. This bound is an explicit activation choice, not an assertion that every historical tree was always policy-valid.

The 22 added checks passed TLC 2.19 / Java 21: safety generated/distinct/depth 10,116/1,718/61 (`root-ignore`), 602/136/21 (legacy), 18,295/2,662/39 (Bridge race with a reachable pre-activation write), and 31/13/13 (invalid candidate). Nine reachability counterexamples witness policy integration (depth 19), protected stale review with three separately protected conflict roots (42), local-only apply (47), derived cursor (28), legacy activation (2), a permitted Bridge write before activation, a stale Bridge validation after policy integration (20), offline old-client local capture/queue before upgrade (31), and a server-side rejected malformed candidate (8). Nine single-fault controls violated their designated invariants with exact witness actions: local-only displacement, incapable-client pull, stale main admission, in-flight policy mutation, excluded Bridge write, excluded projection row publication, activation without reconciliation, excluded candidate admission, and stale Bridge write-seam bypass. The executable checker enforces their witness and trace-depth floors.

This is a **bounded design model**, not feature implementation evidence. The actual Git matcher, blob-byte calculation, full candidate trees, subtree/rename/collision behavior, capability authentication, concurrent root-file edits during capture or in-flight transfer, other unscheduled Bridge write interleavings, arbitrary embedded policy-bearing paths, and policy updates during partial projection/restart need implementation tests or stronger models. Static transition mappings for these new actions point to existing ownership families, not a claim that the root-ignore feature already exists in production.

### Acknowledgement evidence bound (revision 17)

`server.deliveredAckEpoch[c]` captures, at each planned local apply, the canonical epoch whose directory snapshot the pull delivered. `AcknowledgeEvidence(c)` admits an acknowledgement through the current main (server recomputation), the retained delivered snapshot, or reconstruction from contiguous retained event history (`server.historyRetained`). In `disjoint-directory`, Plugin1/Bridge proposals can integrate a newer canonical main while Plugin2's apply pipeline is between its plan and its acknowledgement: before this revision the acknowledgement was permanently blocked there, which is exactly the production `applied_snapshot_unavailable` failure. `AcknowledgeHistorical` marks the reconstructed-evidence acknowledgement. `fm002-reach-ack-reconstruction` proves the historical acknowledgement still completes after a newer pull replaces the delivered snapshot, and `fm002-negative-ack-evidence-loss` proves the model reproduces the stuck state and fails closed when the delivered snapshot is replaced and no event history remains. `AckIntentResolvable` joins the safety invariant set.

### Directory-baseline cursor bound (revision 27)

The bounded `directory-baseline` scenario starts with a locally applied main and queued local work at cursor 1, then advances the server cursor through either a neutral event or a directory intent before acknowledgement. The delivered-snapshot case keeps the cursor aligned. The compatibility case accepts a trailing proposal cursor only when the retained interval is neutral and the snapshot matches; an intervening directory intent or unavailable history rejects it. A second main advance exercises historical reconstruction: a newer acknowledged snapshot may be returned for an older main only with its true cursor and neutral intervening history. Negative controls require exact-cursor rejection, unsupported rebasing over a directory intent or missing history, and the former older-cursor/newer-snapshot label to violate their target properties.

The model abstracts the event interval as a contiguous-retained flag plus its latest directory-affecting sequence. It does not implement event storage or payload parsing; executable regressions cover those production details.

### Completed legacy advance retirement (revision 32)

The `legacy-retirement` scenario models archived queue identity, changing hints and visible edits, nondeterministic transfer status, open-transfer cancellation, processing/accepted rejection, and late acceptance after a missing, expired, or ambiguously cancelled transfer. The late acceptance moves the device ref and prevents a later upload with the old expected ref; an already completed new upload likewise prevents the old transfer's CAS. After authorization a newer queued commit may remain identical to the archived one or advance to a known descendant; an unrelated commit blocks. A separate settled-state invariant enforces this even when the action guard is mutated. The archive is published before authorization, the obsolete upload, queue and pull coordination retire in order, and the journal is cleared last. Plugin1 may crash after any write and resume with a changed volatile counter that does not invalidate the archived stable evidence.

The 109-check matrix includes bounded positive safety exploration, 14 legacy reachability witnesses, and three permanent negative controls. Removing the archived newer-queue binding violates `LegacyArchivedQueueBound` on journal clearance; requiring volatile archive equality violates `LegacyArchiveReusable` after restart; clearing the journal early violates `LegacyRetirementSafe`. A temporary mutation that uploads the ignored delete also violated `AllSafety` at `LegacyNormalUpload`. The model uses symbolic commit ancestry, status, and one preserved edit; the plugin and real local-server tests check Git content, persisted checkpoints, and HTTP cancellation separately. Late acceptance after transfer expiry is modeled but has no end-to-end race test.

### Implementation recovery check

`configs/server-recovery-implementation.cfg` constructs a real divergent second proposal, commits conflict metadata and all three protection refs, prepares a `conflict_resolve` operation, moves `main`, crashes, and recovers from the target ref reading. Startup recovery now commits the complete prepared effect set: resolving-user attribution, audit, both resolution events, device last-success time, and directory result. `ExactPreparedOperationRecovery` passes across 11,389 generated and 3,772 distinct states at depth 56.

The production regression in `tests/phase2.test.ts` performs a genuine conflict resolution, retains the moved Git `main`, rewinds metadata to the prepared state, restarts the server, and verifies the same effects. New conflict-resolution operations persist the resolving user in their prepared manifest; incomplete legacy manifests fail closed rather than fabricating attribution.

### Negative controls and harness

The original fifteen distributed controls mutate one behavior after realistic setup: in-flight target replacement, accepted-root loss, covered-ref rewind, divergent-proposal discard, main move without preparation, early apply acknowledgement, uncaptured Bridge overwrite, recursive tombstone deletion, moved-ref abort, duplicate non-idempotent processing, retry identity mutation, conflict metadata without complete protection, uncertain-CAS abort, seen/applied cursor conflation, and projection cursor publication before complete verification.

The checker requires the exact invariant, witness action, and minimum meaningful trace depth. It rejects timeout, parse/semantic failure, deadlock, wrong invariant, absent/shallow witness, state/depth overflow, required-matrix removal, status mismatch, stale evidence, path traversal, invalid source ranges, state-space collapse, and unexplained greater-than-twofold growth. `tests/formal-checker.test.ts` covers these gates; formal CI runs it before TLC.

### TLC evidence

Final checked run: TLC 2.19, Java 21, one worker, fingerprint polynomial 0. Baselines and lower/upper gates are authoritative in `checks.json`.

| Positive check | Generated | Distinct | Depth |
| --- | ---: | ---: | ---: |
| FM-001 safety / liveness (each) | 237 | 163 | 20 |
| same-path safety | 116,864 | 28,029 | 77 |
| disjoint/directory safety | 383,858 | 47,581 | 73 |
| server recovery contract | 188,452 | 62,080 | 80 |
| Bridge handoff safety | 378,569 | 61,396 | 44 |
| all-actors safety | 2,071,813 | 385,576 | 95 |
| apply projection safety | 496 | 157 | 34 |
| proposal liveness | 106 | 42 | 27 |
| Bridge liveness | 16,963 | 2,846 | 39 |
| server-recovery liveness | 871 | 307 | 48 |
| apply/ack liveness | 484 | 151 | 34 |
| implementation recovery | 11,389 | 3,772 | 56 |

All original twenty reachability checks produced their required witness. All four FM-001 and original fifteen FM-002 negative controls violated exactly their intended invariant with the required meaningful prefix. See the executable summary from `npm run test:formal` for every generated/distinct/depth tuple.

### Traceability and omissions

`trace/transition-map.json` maps every root action and the required production families to existing, range-validated code/test evidence. Revision 48 refreshes method ranges from the source revisions that introduced each reference and adds the implemented delta paths. The schema/map are static design artifacts only: runtime transition instrumentation and replay do not exist, so no runtime trace conformance or implementation proof is claimed.

FM-002 remains bounded and does not prove byte/checksum correctness, Git ancestry implementation, Git-ignore matching semantics, semantic merge formats, filesystem/power-loss durability, editor-buffer flushing, authorization, onboarding, restore, event-pruning recovery, transfer expiry, rename graphs, garbage collection, backup/restore, or real process supervision. Transfer expiry and event-cursor expiry appear in the static production-family map but are not modeled transitions. Audit retention is omitted. The contract-required integrated server/Rust/Node/PostgreSQL deployment fault test remains outstanding.

### Change-proportional apply and capture companion (revision 47)

`OBTSDeltaApply.tla` refines `OBTS-SYNC-DELTA-001` without widening the composed state space. `OBTSDistributedSync.tla` keeps cumulative per-path version sets and abstracts commit and tree identity, so it cannot express whether a target tree equals the authoring base; the companion uses exact symbolic values instead. It has one client, a symbolic server and two paths. `head` is the local commit tree, which is the authoring base M0 once every capture is pushed. A push integrates atomically: an unchanged canonical path takes the local version, otherwise canonical bytes stay and the local version is preserved. Every push advances canonical identity even when the tree is unchanged. The target may be the admitted device commit under the main-advance companion's parent/tree guard, or a server merge; this companion abstracts that choice.

User edits deliver a durable hint or lose it. Hint capture reads only hinted paths; inventory reads every path and may run at any time, and a background tick cannot pass `InventoryPeriod` without one. Apply admits T only when no captured change awaits upload. The footprint is every path where T and M0 differ; each footprint path is re-read in the gate, and a locally changed one is deferred with M0 (or an older sticky base) as its proposal base and stays visible. Paths outside the footprint are neither read nor written. Ref-only apply is the empty-footprint case with no sticky obligation. Journal, recovery publication, acknowledgement durability, crash and restart stay FM-001/FM-002 obligations; directory intents, policy changes and held work are abstracted because the contract widens the footprint for them. Byte-identical edits that a metadata inventory cannot detect belong to the full audit and are not modeled.

`NoLocalEditLost` requires the latest user version to stay visible, captured or server-preserved. `NoPhantomEdit` requires visible bytes outside the dirty set to equal the local commit, so moving refs never turns unchanged bytes into an apparent revert. `StaleBaseRetained` keeps a deferred path's older base until its edit settles, and `MissedEditBoundedDelay` bounds how many background cycles a lost event can delay capture. Liveness `EditsEventuallyCaptured` and `EventuallyConverged` assume weak fairness of hint capture, inventory, push and footprint apply.

| Check | Kind | Generated | Distinct | Depth |
| --- | --- | ---: | ---: | ---: |
| `fm002-delta-safety` (2 user, 1 remote edit) | positive safety | 36,312 | 12,297 | 13 |
| `fm002-delta-safety-wide` (3 user, 2 remote edits) | positive safety | 3,706,672 | 1,143,351 | 18 |
| `fm002-delta-liveness` | positive liveness | 36,312 | 12,297 | 13 |
| `fm002-delta-reach-ref-only` | witness `ApplyRefOnly` | 496 | 342 | 5 |
| `fm002-delta-reach-deferred` | witness `ApplyFootprint` | 111 | 87 | 4 |
| `fm002-delta-reach-untouched` | witness `ApplyFootprint` | 217 | 161 | 4 |
| `fm002-delta-reach-inventory-rescue` | witness `Inventory` | 32 | 28 | 3 |
| `fm002-delta-negative-ref-only-tree` | fails `NoPhantomEdit` | 58 | 48 | 3 |
| `fm002-delta-negative-trust-hints` | fails `NoLocalEditLost` | 210 | 157 | 4 |
| `fm002-delta-negative-skip-inventory` | fails `MissedEditBoundedDelay` | 661 | 481 | 5 |

The three mutants are the shortcuts this contract forbids: moving refs without comparing trees, treating unhinted footprint paths as clean instead of re-reading them, and relying on hints alone. Skipping the inventory also fails `EditsEventuallyCaptured` under the liveness configuration. The transition map cites implemented ref-only apply, hinted capture, file-only scoped apply and touched-file horizon settlement alongside executable regressions. Directory changes, policy changes and uncertain provenance retain the full-path refinement.

Revision 94 adds the preflight clean reference of `OBTS-SYNC-ACK-001` behind two constants, both FALSE in the revision-47 configurations, whose state spaces are unchanged. `UserReverts` lets the user delete what they typed since the path's base (`UserRevert`, on a path without a sticky base); a ghost records the deleted own value. `QueuedRebuild` lets `RebuildWhileQueued` run while captured commit P awaits upload: `lmain` (local_main) moves to canonical main, the local head is reset (`headOwn`), paths still holding P's bytes took canonical bytes until revision 104 (see below), and every other path keeps its bytes, held as P-derived work on P's footprint. Captures wait for the next apply, like the contract's held work, and M0 is `lmain` until then. With values that can repeat, a push moves an accepted path's base to the accepted bytes and settles its sticky base. In the gate, a path of P's accepted integration (`taken`) that still derives from P (no head reset, or held by the rebuild) is unedited only if it equals P's bytes; a deferred one is ordinary work on the target, which carries P's bytes there. Every other path keeps the local head and `lmain` as references. `DeletionNotUndone` forbids an apply that writes a deleted own value back. Accepting `lmain`'s bytes on a P-derived path (`CleanAgainstLocalMain`, the rule before revision 94) fails it with counterexample D of the exact-base analysis: capture, delete, rebuild, push, apply. Treating a path the rebuild overwrote as P-derived (`CleanIgnoresRebuildWrite`) failed `NoPhantomEdit`; revision 104 retires that mutant, since no rebuild overwrites a path of P any more. `NoPhantomEdit` compares unchanged visible bytes with M0, which is the local commit except between a rebuild and the next apply. A push keeps the server's bytes on a path whose base moved (`rejected`, the `keep_server` resolution of a conflicted own proposal, which leaves the proposal an ancestor of the target); a rejected path is not taken and keeps the local head and `lmain` as references. Treating rejected paths as P-derived (`CleanTakesRejected`, the commit-ancestry test of the first revision-93 implementation) fails `NoRebaseOverKeptServer`: a file edited after the capture is deferred with the target as its base, so the next upload would replace the bytes the server kept.

Revision 98 adds the catch-up pass behind `CatchupPass` (FALSE in every earlier configuration, whose state spaces are unchanged). A push records the canonical tree it found; when that tree held another device's change the client had not applied, `ApplyCatchupPass` applies it first, as a durable catch-up does with a retained pull: it writes only its footprint over `lmain`, moves `lmain` to that tree and resets the head. P's accepted paths it did not write keep P's bytes and stay P-derived (`carried`), so `NoPhantomEdit` compares them with P's bytes until the next apply, and that apply judges them against P's bytes. The pass is modeled only where it defers nothing and P kept no server bytes. `CatchupDropsOwn` forgets the carried paths, the plugin before revision 98, and fails `DeletionNotUndone`: capture, delete, remote edit, push, catch-up pass, apply writes the deleted own text back (the seeded single-writer failure where a note renamed during a catch-up came back under its old name).

| Check | Kind | Generated | Distinct | Depth |
| --- | --- | ---: | ---: | ---: |
| `fm002-delta-catchup-safety` (3 user, 1 remote edit) | positive safety | 1,550,378 | 555,633 | 18 |
| `fm002-delta-reach-catchup-deletion-deferred` | witness `ApplyFootprint` | 15,683 | 8,049 | 8 |
| `fm002-delta-negative-catchup-drops-own` | fails `DeletionNotUndone` | 15,683 | 8,051 | 8 |

| Check | Kind | Generated | Distinct | Depth |
| --- | --- | ---: | ---: | ---: |
| `fm002-delta-clean-base-safety` (3 user edits with reverts, 1 remote edit, queued rebuild) | positive safety, adds `DeletionNotUndone`, `NoRebaseOverKeptServer`, `QueuedTextVisible` and `OneWriterNoConflict` | 1,527,542 | 544,701 | 18 |
| `fm002-delta-reach-own-deletion-deferred` | witness `ApplyFootprint` | 6,509 | 3,586 | 7 |
| `fm002-delta-negative-clean-local-main` | fails `DeletionNotUndone` | 6,509 | 3,584 | 7 |
| `fm002-delta-negative-clean-takes-rejected` | fails `NoRebaseOverKeptServer` | 6,346 | 3,497 | 7 |
| `fm002-delta-reach-rebuild-kept` | witness `RebuildWhileQueued` | 100 | 81 | 4 |
| `fm002-delta-negative-rebuild-overwrite-hidden` | fails `QueuedTextVisible` | 100 | 81 | 4 |
| `fm002-delta-negative-rebuild-overwrite-conflict` | fails `OneWriterNoConflict` | 28,649 | 13,824 | 9 |
| `fm002-delta-negative-resolution-skips-kept` | fails `NoPhantomEdit` | 6,884 | 3,785 | 7 |

Revision 104 changes what `RebuildWhileQueued` writes (Recovery And Rebuild): every path of P's footprint keeps its bytes, P's own included, and is held as P-derived work; only paths outside P's footprint that the user left alone take canonical bytes. `QueuedTextVisible` requires P's text to stay in every footprint path the user did not change after the capture until the next apply, and `OneWriterNoConflict` (ghost `ownConflict`, with `remoteValues` recording the versions another writer put on main) forbids a push kept off main where no other writer put main's bytes. `RebuildOverwritesQueued`, the pre-104 rebuild, fails both: at the rebuild itself, and through edit, capture, rebuild, edit, push of P, apply (the edit is deferred at `local_main`), capture, push. `fm002-delta-reach-rebuild-kept` witnesses the kept state. `CleanIgnoresRebuildWrite` and its check are retired because no rebuild overwrites a path of P any more. Because the rebuild moves `lmain` past another device's bytes, a path the server kept over a conflicted P (`rejected`) can fall outside {p : T[p] # M0[p]}; the footprint now covers `rejected` (the `keep_server` rule of `OBTS-SYNC-ACK-001`), and `ResolutionSkipsKept`, which leaves it out, fails `NoPhantomEdit` (capture, remote edit, rebuild, push, ref-only apply leaves P's bytes, which a later capture would propose again). A held path deferred where the server kept its bytes keeps P's recorded base (the held fallback) instead of `lmain`, and `NoRebaseOverKeptServer` now also covers that case. The model's rebuild is refused while a push awaits resolution (`rejected = {}`), as the plugin refuses it while a conflict awaits review. Values repeat once a held path is reverted to P's recorded base, so `StaleBaseRetained` flags a stale base equal to the captured head only when it is also the applied target, and `NoPhantomEdit` accepts a sticky-stale file equal to its own base; the catch-up pass is modeled only with no sticky-stale path. The ghosts change the state counts of every delta configuration.

The projection does not model several paths of one commit, a resolution other than `keep_server` of a conflicted P, stale-editor saves after the capture (R1 belongs to `OBTSStaleProposal`), or a catch-up pass over a sticky-stale path; the implementation judges the commit's tree entries per path and has executable regressions in `tests/plugin-stale-proposal.test.ts`.

### Canonical commit selection companion (revision 48)

`OBTSMainAdvance.tla` checks the exact commit selection that the composed version-set model abstracts. Its eight immutable proposal shapes cover independent sole-parent, parent-is-current-main and integration-tree-equals-device-tree facts. An eligible integration reuses the admitted device commit; every other shape selects a server merge. Preparing the target, publishing main and publishing the result remain separate durable boundaries. One crash may interrupt any boundary; restart reuses the prepared target. This companion assumes the existing per-vault serialization and successful CAS; the composed model retains CAS failure and integrity-recovery coverage.

The matrix includes safety, fair-retry completion, direct-target and merge-fallback witnesses, recovery after ref publication, and negative controls that omit either the parent or tree guard. `ParentGuard` and `TreeGuard` reject unsupported direct advancement; `PreparedBeforeAdvance` preserves journal ordering. Git parent parsing, actual byte equality and policy computation remain implementation obligations. OpenAPI fields and explicit conflict-resolution parentage are unchanged.

Measured generated/distinct/depth: safety and liveness 160/128/6; direct-target witness 46/46/3; merge witness 25/25/3; recovered publication 113/105/6; unsafe-parent control 28/28/3; unsafe-tree control 43/43/3. The complete sync matrix passes all 192 required checks.

### Directory retention checkpoint companion (revision 63)

`OBTSFolderApply.tla` checks the device's directory state across an apply (`OBTS-SYNC-DIR-002`). One device holds the empty folder d; the user deletes and re-creates it, also while an apply runs. Another device adds a note under d, creates folder e, deletes folder f, neither of which the user touches, replaces d (`OtherReplacesFolder`: it deletes d or an ancestor and makes a folder at d again, so the target lists d under a directory deletion of its own) and deletes an empty ancestor of d (`OtherDeletesAncestor`: the target's directory deletion covers d and the target does not list it). The directory state is the set of folders seen at the last observation and a pending delete or create intent for d; a later intent replaces an earlier one. `Capture` turns a recorded folder that is gone into a pending delete intent and a present folder that was not recorded into a pending create intent. `ProposeWithIntent` lets the server decide the deletion (a note another device placed in d keeps d canonical as a protected conflict) and `ProposeCreate` the creation; `ProposeExplicitBase` is a proposal whose captures do not cover d, so the intent stays pending while the target of the accepted commit still lists d (a pending deletion) or does not list it (a pending creation). The apply has five steps. `ApplyPlan` fixes the target, the pre-apply presence of d and the plan-time list of folders the pending intent or the last observation shows the user removed. `ApplyRemoveOwn` removes the pre-apply d when the target's own directory deletion covers it. `ApplyWrite` materializes the target except a listed folder on the plan-time list and a pre-apply folder that is gone at the directory step and that no own directory deletion covers, writes another device's note with its parent folder, and removes the untouched f. `ApplyRestart` is a crash after the write that repeats the apply from its journal, and `ApplyFinish`, which resets the observation to the disk, records every expected folder that is absent as a pending delete intent, and turns a pending create intent whose folder the last observation saw and that is absent now into a pending delete intent, unless the apply may have removed that folder itself (present before the apply and covered by a directory deletion of the apply). That create intent is held: it counts as the user's kept creation even when the user removed the folder during the apply or makes and removes it again before the next observation, because nothing shows who removed it. Safety checks that a deleted folder is not visible again unless another device's note now lives in it (`UserFolderDeletionKept`), that the deletion is never forgotten while the server lists d as an empty folder (`UserFolderDeletionRecorded`), that the apply never takes its own removal for the user's (`TargetFolderPresent`), that untouched folders follow the last applied target (`ForeignFolderChangesApplied`), that another device's note is never dropped (`ForeignNoteKept`), that a pending create intent describes a folder that is present, still recorded as observed, made by the user or held (`CreateIntentDescribesFolder`), and that the reconciliation never turns the creation of a folder the user made and kept into a deletion (`UserCreationKept`). Three reachability witnesses reach an apply whose target lists d and that leaves the deletion in place, made before planning (`NoKeptDeletion`) or while the apply runs (`NoDeletionKeptDuringApply`), and a reconciliation after an apply whose target does not list d that turns the stale create intent into a deletion (`NoStaleCreateDecided`). Five negative controls: `materialize-all` creates every explicit target folder, as before revision 97, and `plan-only` decides only at planning, as at revisions 97 and 98; both violate `UserFolderDeletionKept`. `ignore-own-removal` treats every pre-apply folder gone at the directory step as the user's deletion and violates `TargetFolderPresent`. `keep-stale-create` leaves every pending create intent pending, as before revision 103: the creation reaches the server after the user removed the folder, and the next apply brings it back (`UserFolderDeletionKept`). `drop-own-removed-create` also turns the create intent into a deletion when the apply's own directory deletion removed the folder, and violates `UserCreationKept`. Booleans abstract paths, identities, generations and the server's directory classification; the model proves no adapter or production behaviour.

`OBTSDirectoryCheckpoint.tla` checks how event retention interacts with historical directory snapshots, which the composed model collapses into one `historyRetained` flag. A vault appends directory-changing or directory-neutral events, a new device pins the then-current main as its transfer target while main keeps advancing, and retention prunes the oldest retained event. Each prune folds the removed event into one per-vault checkpoint whose cursor never moves backward. A store that pruned before the checkpoint existed can be upgraded once; it seeds the cursor at the later of its last directory-changing event and its newest pruned event. Serving a pinned target replays retained events after the checkpoint and must return the exact directory set of that main, or fail closed when the checkpoint is ahead of the target.

`ServedExact` requires every served snapshot to equal the snapshot at the pinned event. `UnavailableOnlyBeyondCheckpoint` requires a refusal only when the target precedes the checkpoint. `CheckpointExact`, `CheckpointContiguous` and the temporal `CheckpointMonotonic` constrain the checkpoint itself; `PinnedEventuallyResolved` requires every pin to be served or refused after the upgrade under weak fairness. The negative controls are the three shortcuts this design forbids: pruning without folding (refuses a target that the checkpoint should cover), advancing the cursor without applying the pruned intent (serves the wrong directory set) and seeding a legacy store at its newest pruned event even when a retained event changed directories later (serves directories created or removed after the pinned main). Two reachability witnesses show a historical target being served after a prune and after a legacy upgrade.

Measured generated/distinct/depth with four events: legacy safety and liveness 505976/201134/11; fresh-store safety 125953/55675/10; pruned-target witness 4418/3782/6; legacy-upgrade witness 25875/17515/7; no-fold control 4418/3782/6; stale-fold control 7946/6470/6; oldest-seed control 26383/17546/7. Path normalization, ancestor creation and descendant removal stay in the implementation and are covered by `tests/directory-checkpoint.test.ts` and the chunked-transfer regression in `tests/phase1.test.ts`.

## OBTS-FM-003: Focused Bridge Bounded-Body Projection

| Field | Value |
| --- | --- |
| Status | Accepted bounded architecture model; independently reviewed implementation and synthetic-stack receipts recorded separately |
| Architecture revision | 6 (same unlanded change) |
| Refined contracts | `OBTS-BRG-PROJ-001`, `OBTS-BRG-BODY-001`, ownership aspects of `OBTS-BRG-QUERY-001` |
| Specification | `OBTSBridgeBoundedBody.tla` |
| Check matrix | `checks-fm003.json` (39 required checks: original 22 retained and 17 added) |
| Executable check | `npm run test:formal:bridge`; also in default `npm run test:formal` |
| Trace map | `trace/fm003-trace-map.json` |

### Bounds and correction

The original agent-authored draft equated one row with one file and its body size; that abstraction could not expose reviewed tag/link row overflow or oversized metadata starvation. The corrected model has four files (including a private file), two body slots, input sizes 1/3/2/4, input-file limit 4, shared in-flight input budget 6 and aggregate 10 above the retired limit 6. Thirteen independently identified/kinded/sized rows include F1 metadata plus two tags, two links and two blocks; F2/F4 metadata sizes 9/8 exceed the normal batch-byte budget 6. Normal rows obey count 2 and bytes 6; two normal block rows of size 4 make byte pressure non-vacuous. These are symbolic fixtures, not MiB conversion factors or a parser expansion ratio.

Acquisition and revision/OID verification are separate from row enqueue and commit. A normal batch must flush before a singleton can acquire the shared permit; the singleton retains both permit and file body ownership through commit and cleanup. Failed/cancelled work drains before settling. Required rows are independent of the implementation's completion predicate: the omitted-row control deliberately omits row 13 from that predicate while the cursor invariant still demands all thirteen. Cursor publication additionally requires empty pending work, no body leases/singleton owner and cleanup completion.

File acquisition and each file's row stream are ordered to bound the search while allowing two bodies and interleaved row streams. Healthy projection begins at cursor 1 and reaches cursor 3 through a second target; restart scenarios instead replay one interrupted target with previously committed rows retained. Partial/superseded-row deletion is abstract cleanup, not a proof of SQL deletion or revert behavior. Weak fairness applies to each finite acquisition/verification/release/enqueue action and commit, singleton cleanup, failure drain, restart and completion. Source-failure drain additionally uses the existing source-failure fairness. No liveness guarantee is made under endless external cancellation or unavailable source/DB.

### Checked evidence

The corrected run used actual TLC 2.19 / Java 21, one worker and fingerprint polynomial 0, with SANY first. All original 52 FM001/FM002 checks remain unchanged and passing. FM003 has nine positive checks and thirty reachability/negative controls. Positive generated/distinct/depth baselines and half-baseline floors are recorded in the manifest; the largest positive search is 23,798 distinct states (below the 100,000 ceiling), not an unbounded production proof.

| Positive checks | Generated | Distinct | Depth |
| --- | ---: | ---: | ---: |
| bounded safety / liveness | 7,602 | 2,506 | 78 |
| source-failure safety / drain | 64,088 | 23,798 | 78 |
| caller-denial safety | 16,884 | 4,166 | 78 |
| cancellation safety / drain | 34,884 | 12,416 | 78 |
| partial-restart safety / liveness | 54,999 | 18,063 | 51 |

New reachability witnesses include singleton enqueue/cleanup (depths 6/8), partial restart (10), replay reaching Ready (45), cancellation while owning a singleton (8), all seven F1 rows committed (15), second target cursor (78), and normal byte pressure (13). Existing failure-release checks now require release while actually Failed rather than accepting an unrelated successful release.

| New negative control | Required violation | Generated / distinct / depth |
| --- | --- | --- |
| old unbatched metadata/tag/link fanout | `BatchBounded` via `EnqueueLegacyFanout` | 11 / 8 / 5 |
| oversized row has no singleton admission | `ProjectionCompletes` temporal counterexample with fair normal actions and supported input | 448 / 160 / 24 |
| oversized row mixed with normal rows | `BatchBytesBounded` via `MixOversizedRow` | 50 / 29 / 8 |
| omitted row / premature completion | `CursorAfterVerifiedRows` via `AdvanceCursor` | 3,488 / 1,148 / 37 |
| permit released after commit but before singleton cleanup | `SingletonOwned` via `ReleasePermitEarly` | 79 / 40 / 8 |

The old fanout control enqueues five normal metadata/tag/link rows totaling five bytes: it isolates row-count overflow without violating the six-byte budget. The starvation check requires the sole configured temporal property to fail, an actual verification prefix and a complete finite search; the harness distinguishes temporal counterexamples from invariant failures. It does not turn a hand-authored rejection into alleged starvation evidence. All six original negative controls still reach their declared violations.

```text
npm run test:formal
Formal checks complete: 52 required checks; 0 current candidate counterexample(s).
FM003 passed: 39 checks; 9 positive, 30 reachability/negative controls.
```

### Conformance boundary

Hard obligations concern input-file bytes, finite body ownership, normal encoded-parameter payload/row count and singleton concurrency/ownership. There is no numerical encoded-singleton ceiling or hard RSS bound: parser trees, normalization/encoding, derived singletons and driver/response copies require separate costing and high-water measurements. The model does not prove the SQL compiler/authorization implementation, legacy lexical equivalence, graph completeness, context ranking, response format/order, parser behavior or physical durability.

The independently cleared core 0.1.3 lane has since corrected those original gaps: normal/singleton batching, lexical equivalence, complete graph queries and response ownership have component evidence in `trace/fm003-trace-map.json` (157 units and 13 actual-PostgreSQL checks, parent-reported). The parent also reports Node 299 and 30 local full-stack checks including distributed 8-to-72-MiB RSS, pending-edit SIGKILL and client-volume restore. This architecture-only worker gate does not rerun or reinterpret that evidence as worker acceptance. Worker implementation, near-64-MiB input counters and the final post-worker stack were subsequently completed; see `trace/fm003-worker-trace-map.json` and `docs/bridge-embedding-worker-evidence.md`. Its `checked-worker` status requires independent-review attribution and passing disabled/local stack reports for the same binary. Isolated near-limit RSS, live delivery and complete runtime/TLA trace conformance are not claimed. Derived normalized plaintext in PostgreSQL/backups remains permitted query projection, never raw body authority; output metadata remains output-proportional, not capped at an internal page size.

### FM003 independent embedding-worker companion

| Field | Value |
| --- | --- |
| Contract / revision | `OBTS-BRG-EMBED-001`, `OBTS-BRG-BODY-001`; revision 6, unchanged |
| Specification | `OBTSBridgeEmbeddingWorker.tla` |
| Matrix | `checks-fm003-workers.json`: 48 required checks, independent of the unchanged 39 projection and 52 baseline checks |
| Entry point | `npm run test:formal:workers`; included in `test:formal:bridge` and default `test:formal` |
| Mapping / reduced actual traces | `trace/fm003-worker-trace-map.json`, `trace/fm003-worker-counterexamples.json` |
| Actual action exercise | `trace/fm003-worker-action-coverage.json`, bound to model/configuration digests |
| Implementation status | Forthcoming; static mapping only, not runtime trace replay |

**Why separate:** projection `DriftRevision` only permits an unverified file to drift. It cannot expose updates after capture while a provider is pending, nor a headless/body lock cycle. The companion keeps the already-correct complete-row/cursor/audit projection model unchanged rather than exploding its thirteen-row state space or implying temporal composition.

**Exact finite bounds:** one symbolic note (trusted background, no caller/private-note exclusion), one reused block ID, one worker, one API operation and one shared body slot. A queue contains at most one thin expected note-revision/embedding-schema-epoch/block-epoch/hash tuple, not a body. Source and SQL revisions each range over 1/2; block hash and epoch independently range over 1/2. Each attempt extracts two chunks sequentially with one symbolic payload unit per provider batch. The embedding schema/model epoch independently ranges over 1/2, with captured/vector/retry schema tokens over 0/1/2. There is at most one source OR hash OR block-epoch OR embedding-schema replacement, one failure OR cancellation, and one API operation. Source and schema replacement are checked in separate configurations, not concurrently combined. There is no numerical connection from these symbolic units to input MiB, encoded bytes or RSS; the existing 64-MiB default input and normal derived-write/singleton contracts are unchanged.

**Actions and ownership:** `TakeQueue`, `WorkerHeadless`, `WorkerBody`, `AttestBody` acquire in headless-before-body order and release headless before `BuildBatch`/`ProviderReply`/`ProviderFailure`. Input and payload stay under the body permit until consumption/disposal; `Drain` releases before another capture. `SourceEdit` occurs while provider input is already captured; `PublishProjection` may precede or follow result completion and invalidates prior vectors/retries. `ReplaceBlock` independently changes hash or epoch even with unchanged parent note revision. `CompleteSQL` atomically compares captured SQL-generation tokens, including the embedding schema/model epoch for notes AND blocks, returns matched zero and preserves current vector/readiness/retries for stale success/failure. An old attested source result may match an old SQL projection until publication; `RejectAttestation` prevents a fresh capture against an obsolete source token. Reindex uses the same abstract guarded block publication, not a concrete SQL block-stream proof. `SchemaReset` may occur during `Provider` or `Complete` (completion SQL pending before its atomic mutation), advances only the SQL embedding epoch and invalidates vectors/readiness/retries. These schema configurations keep source revision, note revision, block hash and block epoch unchanged: the old model result must not apply even for equal dimensions. `AttestBody` deliberately checks only source revision, not the embedding epoch or a filesystem model fingerprint. The pending SQL abstraction covers an old statement reaching its mutation after reset; process death/backend lifecycle and actual MVCC interleavings are not modeled.

`Cancel` retains input/payload ownership while `LateReply` ignores the result, then `Drain` disposes it. The model does not prove that an unresponsive transport is interruptible: actual shutdown/cancellation must either dispose transport ownership or safely retain-and-drain it. Positive `ApiProgress` checks an API holding headless while waiting for the provider-owned sole body slot; correct completion is SQL-only. The inverse-acquisition mutant takes body before headless; the completion-lock mutant waits for headless before releasing body. Both reach actual TLC deadlocks with `body=worker`, `headless=api`, `api=WaitBody`, and worker respectively `WantHeadless` or `Complete`.

**Fairness:** safety uses no fairness. Liveness adds individual weak fairness for queue/capture/attestation/build/provider reply/consume/SQL completion/projection publication/drain/API continuation (and the legacy empty-snapshot action in its negative control). Edits, schema reset, failure, cancellation and API start are optional, not forced. Source/SQL remain available, provider replies eventually, external mutations/faults are finite and generations stabilize. Checked temporal obligations are eventual stable readiness, drain, waiting-API progress and retry of pending new source and schema SQL generations. Sixteen reachability checks prevent vacuity: the original nine cover stale note/block success and failure, old-source result before index catch-up, late cancelled reply, new-generation retry, API wait and fresh-capture attestation rejection. Seven added checks cover schema-stale note/block success and failure, current-schema retry, reset while completion SQL is pending and actual inverse-order headless acquisition.

**Actual TLC evidence:** TLC 2.19, one worker, fp 0, SANY before each normal matrix run. All 48 pass their declared outcome. Eighteen positive checks pair safety/liveness; sixteen reachability checks and fourteen negative controls require exact outcomes/witnesses and meaningful trace depth. State-space baselines/floors and budgets live in the matrix; largest positive is 908 distinct states.

| Positive pair (each) | Generated | Distinct | Depth |
| --- | ---: | ---: | ---: |
| note / reindex (each pair) | 287 | 196 | 30 |
| block hash / block epoch (each pair) | 141 | 104 | 29 |
| provider failure | 1,334 | 908 | 39 |
| cancellation | 1,126 | 759 | 38 |
| schema note / block / reindex (each pair, failure enabled) | 924 | 671 | 38 |

Negative controls reproduce empty-inner starvation (`EventuallyReady`), ID-only success/failure and reindex, independently ignored hash and epoch (`GenerationSafe`), late cancelled matched result (`CancelledSafe`), and the two real lock-cycle deadlocks. Their generated/distinct/depth tuples are respectively 3/2/2, 118/76/14, 119/84/11, 118/76/14, 63/47/13, 63/47/13, 19/19/8, 6/6/5 and 32/27/13. Reduced actual TLC traces are retained for review, not claimed as implementation regression replay. Five added ignore-schema controls fail `GenerationSafe`: note success, block success and reindex each explore 128/93/13; note/block failure each explore 50/41/10. Same-source schema retry reaches 437/325/22; pending-SQL reset reaches 29/26/9; inverse headless reaches 4/4/4. All original 30 worker baselines remain unchanged.

Review 9e4558bf identified false action-to-check attribution despite correct model semantics. The corrected mapping uses inverse-acquisition, failure, hash/epoch and cancellation configurations that actually exercise those actions, plus failure/drift for attestation rejection. Every mapped action/check pair must have nonzero generated-successor coverage from TLC, not merely a known ID or syntactically present action. `--validate-only` verifies stored coverage and exact model/configuration SHA-256 digests; normal TLC runs independently enforce mappings against fresh `-coverage 1` output. This is finite model-action exercise, not implementation coverage or trace conformance. The Bridge baseline entry points retain 52 + 39 + 48 = 139 existing checks without modifying those baseline, projection, or worker models. The repository default additionally runs the independent FM004 deletion and FM005 Bridge external-protocol matrices.

**Omissions and handoff:** `CompleteSQL` and replacement are atomic abstract linearization points. A READ COMMITTED `UPDATE blocks ... FROM notes` revision predicate alone does not prove that atomicity: use a parent-row transactional guard/consistent lock order or a target-row epoch and coordinated replacement. Schema/model invalidation must likewise serialize with note/block mutation: update a target-row schema epoch with invalidation or use consistent transactional guarding. A source-only CAS or separate global-schema preflight/snapshot does not protect against an old SQL statement completing after a reset, including after process death. Multiworker scheduling, backend/process lifecycle, combined source-plus-schema changes, SQL/MVCC execution, source SHA/OID computation, filesystem faults/durability, block cleanup details, embedding arithmetic/quality, parser/HTTP encoding/driver allocations and RSS are not proved. The worker trace map gives exact existing seams and actual-PG/fake-provider/shared-headless regressions still required; neither core evidence nor green TLC establishes worker implementation conformance.

## OBTS-FM-004: Whole-Vault Deletion Lifecycle (accepted formal architecture)

| Field | Value |
| --- | --- |
| Status | Accepted formal architecture; repository gate evidence approved by independent review |
| Architecture revision | 7 (preserved; no additional bump) |
| Refined contracts | `OBTS-SAF-008`, `OBTS-SEC-DEL-001`, `OBTS-PER-DEL-001`, `OBTS-DASH-DEL-001`, `OBTS-VER-DEL-001` |
| Specification | `OBTSVaultDeletion.tla` |
| Check matrix | `checks-fm004.json` (29 required checks) |
| Checker | `scripts/check-deletion-model.mjs`; SANY before each TLC matrix run |
| Implementation map | `src/server/vaultLifecycleCoordinator.ts`, `src/server/metadataStore.ts`, `src/server/chunkTransferService.ts`, `src/server/app.ts`, `src/server/syncService.ts`, `src/server/connectionService.ts`, `src/shared/types.ts`, `frontend/dashboard/src/api/client.ts`, `frontend/dashboard/src/api/types.ts`, `frontend/dashboard/src/components/SettingsPage.svelte`, `openapi/openapi.yaml`, and `tests/vault-deletion.test.ts` provide the current implementation/evidence map |

### Corrected lifecycle boundaries

The accepted model separates volatile request/captured identity, runtime admission closure, durable intent/revocation/job publication, observable 202 acceptance, durable restart discovery, erasure, final completion, and relative receipt expiry. `CaptureRequest` captures route target, owner, and typed confirmation identity. `CloseAdmissions` closes target admission without waiting for drain. `PublishIntent` durably writes intent, revocation, target, and the deleting lifecycle record; only `PublishResponse202` may set observable acceptance. `RejectIntentPublication` leaves all durable deletion state unchanged and permits reopening only when publication is unambiguously rejected. An ambiguous outcome remains closed and cannot be reopened by the model. `Crash` clears volatile request/capture state; `Restart` discovers only a durable deleting job after `RestoreDeletionBarrier`. The mapped implementation now covers the core HTTP, metadata, coordinator, transfer marker/inventory, startup barrier, shared client types, and Settings seam. Runtime conformance is not claimed for every listed vault-touching path, physical secure erasure, distributed locking, or all model counterexample families; those remain residual verification obligations.

The accepted model binds the typed confirmation identity to the captured target, models same-owner wrong confirmation and stale live-selection mutants, and retains wrong-owner/unknown-target controls. HTTP 404 equivalence, repeated-request idempotence, exact API schema, and status/list redaction remain explicitly runtime/API obligations rather than claims of this bounded state model.

### Scope, preservation, and fail-closed behavior

Five finite residue classes stand for exact target-owned server scope: Git/history; metadata/history (sync, operation, directory, conflict, history-index and event state); transfer/temp; device credentials/connections; and diagnostics. An unattributed-residue state blocks correct completion; a mutant that completes anyway is rejected. Startup repair/recreation after receipt/expiry, protected local/Bridge/backup mutation, and other-vault mutation each have focused negative controls. Exact-path validation, symlink safety, complete legacy residue inventory, and ownership attribution remain runtime obligations.

The lifecycle is active or `blocked_integrity` -> deleting -> deleted receipt -> expired. A completed or expired target cannot be recreated/reopened. Local client files, independent Bridge filesystem/PostgreSQL state, and backups remain outside the erasable set. Receipt retention is the approved 30 days after completion; `ReceiptDays = 3` logical ticks are a relative bounded abstraction and cannot advance before completion. The relative receipt age persists through restart and `ReceiptEventuallyExpires` is checked under explicit fairness.

### Bounds and assumptions

Two vaults/two owners, one target, one admitted slot, one detached slot, one crash/restart, one finite erase fault, one finite final-publication fault, and five residue classes keep the state space reviewable. Positive liveness assumes finite faults, fair scheduling, one owner/process per data directory with prior subprocesses stopped at restart, and ordinary supported filesystem durability. No distributed-lock, wall-clock, physical secure-erasure, or implementation-conformance claim is made.

### Matrix and required controls

Positive checks cover safety, conditional deletion liveness, blocked-integrity deletion safety, and conditional receipt-expiry liveness. Reachability checks require deletion-state crash/restart barrier restoration, erase-fault retry, final-publication retry, post-final-fault crash/restart, receipt expiry, blocked target, pre-intent crash/restart, intent-publication rejection, and durable 202 acceptance. Negative controls require exact witnesses for failed-publication mistaken acceptance, response-before-durability, same-owner wrong phrase, stale live selection, wrong owner/unknown target, erase-before-intent, admission after closure, premature completion, unfinished expiry, early lease release/late reuse, unattributed residue completion, startup recreation, protected boundary mutation, other-vault mutation, and ambiguous-publication reopening.

The checker rejects parse/semantic failure, unexpected deadlock, timeout, resource overflow, wrong invariant, missing/shallow witness, state-space collapse, and matrix drift. It has no production source map.

### Accepted formal architecture/repository-gate evidence

Actual run: Java 21.0.12.1, TLC 2.19, SANY first, one worker, fingerprint polynomial 0. Full logs and witnesses are under `/tmp/obts-dashboard-stage2/fm004-corrections/evidence/`.

| Check family | Outcome | Generated | Distinct | Depth |
| --- | --- | ---: | ---: |
| deletion safety/liveness (each) | PASS | 20,846 | 3,153 | 21 |
| blocked safety | PASS | 20,250 | 3,039 | 21 |
| receipt expiry liveness | PASS | 20,846 | 3,153 | 21 |
| deletion crash/restart witness | REACHED | 81 | 40 | 6 |
| erase fault then retry | REACHED | 41 | 22 | 6 |
| final publication fault then completion | REACHED | 2,031 | 290 | 11 |
| final fault then crash/restart | REACHED | 2,056 | 296 | 12 |
| receipt expiry | REACHED | 2,050 | 293 | 14 |
| all remaining reachability/negative controls | REACHED | see result artifact | see result artifact | exact witnesses |

Independent review approved this evidence for the repository gate. FM004 acceptance is an architecture/formal gate only: no backend/API/UI implementation or runtime conformance is claimed, and all runtime obligations remain.

## OBTS-FM-005: Bridge External Write And Export Protocol

| Field | Value |
| --- | --- |
| Status | Accepted focused bounded model |
| Architecture revision | 84 (delete lane; revision and export lanes unchanged since 12) |
| Refined contracts | `OBTS-BRG-WRITE-001`, `OBTS-BRG-DEL-001`, `OBTS-BRG-EXPORT-001`, export ownership aspects of `OBTS-BRG-BODY-001` |
| Specification | `OBTSBridgeExternalProtocol.tla` |
| Check matrix | `checks-fm005.json` (26 required checks) |
| Executable check | `npm run test:formal:bridge-protocol`; included in the Bridge and repository formal entry points |

The revision lane separates caller admission from the atomic source-revision seam. Matching preconditions authorize one mutation; missing and stale inputs reject without mutation; a source change after preparation rejects at the seam. Three controls deliberately accept missing, stale, or post-validation-drift writes and must violate `RevisionMutationAuthorized`.

The delete lane (`Mode = "delete"`, revision 84) runs the same admission and seam actions for a file delete, whose outcome is absence rather than new bytes, so matching, drift and liveness carry over unchanged. Its fault modes describe the file's local work: `uncaptured` current bytes that a Bridge write produced and the client has not committed, and `conflicted` device work awaiting review. A matching delete over either is rejected without mutation (`RejectUnsettledDelete`), and `DeleteKeepsHistory` requires every delete to remove only bytes that history holds while local work is settled. The control `DeleteOverUnsettledWork` skips that check and must violate `DeleteKeepsHistory`.

The export lane selects the policy-visible candidate set before hydration, owns at most one candidate body, releases it after private spooling, writes the manifest before entries, and reaches terminal state only after archive completion or cancellation drain. Three controls deliberately hydrate a denied file, write an entry before the manifest, or claim completion while retaining a body lease.

Actual TLC 2.19 used one worker and fingerprint polynomial 0. Thirteen positive safety/liveness checks passed; six reachability checks and seven negative controls produced their declared invariant witnesses. The largest positive search was 50 generated / 24 distinct states at depth 11. Revision safety/liveness used 8/4/4; missing 7/3/3; stale 6/3/3; drift 12/6/5; export safety/liveness 20/10/10; export cancellation safety/drain 50/24/11; delete safety/liveness 8/4/4; delete drift 12/6/5; delete over uncaptured work 6/3/3. The conflicted-work rejection witness and the unsettled-delete control are reached at depth 3. SANY passed before the matrix.

The model assumes a finite two-file visible export plus one denied file, one export body slot, deterministic eventual progress, and one symbolic external source change. Local work is a per-run constant: the model does not explore a capture that settles it during the request, the client queue read, batch composition, or Git capture itself. It does not model token hashing, file bytes, SQL policy compilation, ZIP/path implementation, disk permissions/capacity, HTTP response-drop mechanics, timestamps, ETag parsing, database isolation, filesystem durability, or runtime conformance. Those remain executable and operational evidence obligations.

## OBTS-FM-006: Durable Browser-Assisted Onboarding

| Field | Value |
| --- | --- |
| Status | Accepted focused bounded model |
| Architecture revision | 21 |
| Refined contracts | `OBTS-SYNC-ONB-001`, `OBTS-SAF-002`, `OBTS-SAF-005`, `OBTS-SAF-009` |
| Specification | `OBTSOnboarding.tla` |
| Check matrix | `checks-fm006.json` (11 required checks) |
| Executable check | `npm run test:formal:onboarding`; included in the repository formal entry point |

The model separates the pending browser deadline from the approved enrollment lease, publishes durable consent before registration (the early disposition choice made before browser approval or confirmed afterward), pins one immutable server baseline while canonical state may advance, consumes authorization at device registration, transfers with a durable chunk cursor and target-bound complete final checkpoint, publishes recovery before replacing non-empty local state, and records local apply, durable acknowledgement (which permits checkpoint cleanup), catch-up transfer/checkpoint/apply/acknowledgement, and activation as separate boundaries. It preserves those durable boundaries across one crash/restart. Protocol fields denote already published durable records; `running`, `crashCount`, and `lastAction` are the execution layer. Crash therefore discards execution while retaining published state, and the negative controls model incorrect publication ordering. Host flush behavior remains an implementation obligation.

Four positive checks cover empty and non-empty safety/liveness. One reachability check proves transfer restart after durable chunk progress. Six negative controls deliberately reuse the pending deadline after approval, retarget the approved snapshot, transfer before credential publication, apply before recovery, enter the post-transfer phase without a complete checkpoint, or activate before durable acknowledgement. Each must violate its named invariant with the declared action witness.

Actual TLC 2.19 used one worker and fingerprint polynomial 0. Empty safety explored 1199 generated / 781 distinct states at depth 21; empty liveness 179/123/18; non-empty safety 1527/921/22; and non-empty liveness 196/134/19. The restart witness reached 59/48/8. All seven negative controls reached their intended violations between depth 3 and 9. SANY passed before the matrix.

The model does not prove cryptography, Git object or manifest correctness, filesystem durability, wall-clock scheduling, iOS background execution, Rust/Node process supervision, HTTP proxy behavior, or implementation conformance. Executable fault tests and real-device/deployed-Bridge evidence remain mandatory.

### Enrollment receipt and recovery companion (revision 45)

`OBTSOnboardingRecovery.tla` extends the evidence without changing the original matrix. The previous abstraction treated registration and durable client context as one publication. The `legacy-context` control now reproduces the actual missing-analysis failure: context remains only in modal memory, the server accepts enrollment, process termination removes volatile context, and restart violates `ResumeHasContext`. Correct publication retains identity, original approval baseline, mode and consent before `Accept`; `PublishReceipt` remains separate so lost replies can be replayed. One crash, two heads and two symbolic chunks bound the search.

`Recover`, `Apply`, `CompleteLiveApply`, `Ack` and `CatchUp` impose unresolved-journal admission and acknowledgement ordering. Controls reproduce overwriting an unresolved journal after restart, discarding a complete checkpoint after main advancement, applying a new head before settling the pending acknowledgement, losing a durable catch-up obligation after acknowledgement, and publishing an upload captured from intermediate rollback ancestry. Revision 26 models edits during a live apply and a second edit during snapshot capture: the changed path remains visible while the apply completes, a captured snapshot may lag the latest edit without blocking completion, and the latest visible version remains recoverable for follow-up capture. Revision 45 adds durable catch-up edit capture against a validated exact intermediate tree, binds captured paths to pre-apply M0 (with an older path obligation taking precedence), and retains a durable edit obligation until final-canonical proposal scheduling. Completion and retirement cannot bypass capture or handoff. Negative controls reach skipped capture, wrong intermediate-tree identity, dropped handoff, and intermediate-ancestry upload. Crash/restart witnesses cover durable capture and the handoff phase. `current-live-edit-block` reproduces the previous visible setup failure; `discard-live-edit` proves completion cannot drop the edit; `multi-edit-capture` requires the second edit interleaving to be reachable. The earlier interrupted-apply divergence and discard controls remain. Model state represents validated tree identity and durable capture/scheduling records; it does not prove their concrete validators or storage durability. Fair liveness assumes successful storage/network retry and one eventual restart.

The TLC checker passes SANY and twenty four companion checks. Safety, base retention, eventual completion, and eventual edit scheduling each explore 3,502 generated / 1,969 distinct states at depth 28. The skipped-capture, wrong-tree, dropped-handoff, and both crash/restart witnesses reach their designated states. `scripts/check-onboarding-recovery-model.mjs` requires exact invariant/action witnesses, bounded state/depth exploration, successful positive completion and no parse/resource/deadlock failure. Both onboarding and full formal commands include it.

| Boundary | Implementation | Executable evidence |
| --- | --- | --- |
| `PublishContext`, `Accept`, `PublishReceipt`, `Restart` | `prepareReplacementOnboarding`, `finishOnboarding`, `finishOnboardingInternal`; `ConnectionService.statusInternal` and `existingCompletion` | `tests/onboarding-mobile-restart.test.ts`: real packaged modal, historical null-analysis migrations and separate credential/identity/marker SIGKILL seams |
| `PlanApply`, `DivergeEdit`, `BeginLocalCapture`, `SecondEditDuringCapture`, `FinishLocalCapture`, `CompleteLiveApply`, `Recover`, `Apply` | `admitApplyRecovery`, `applyRecoveryValidationReason`, `validateApplyJournalPolicy`, `initialize`, `applyTargetMain`, `writeTargetFilesFromJournal`, `localChangedPathsFromTree`, `queuePreservedLocalChanges`, `recoverDivergedApplyWithPreservedLocalChanges`, `completeInterruptedApply` | `tests/onboarding-recovery.test.ts` and `tests/phase1.test.ts`: live edit survival during apply, repeated edits during snapshot capture, queued local proposal, server-side conflict outcome, damaged recovery/displacement and interrupted-apply resume; mobile process restart at recovery/files/committed boundaries |
| `Chunk`, `AdvanceMain`, `Ack`, `CatchUp`, `LoseCatchUp`, `CaptureInterim` | `pull`, `retryPendingAppliedAcknowledgement`, `settlePreviouslyAppliedPullCheckpoint`, retained catch-up marker, intermediate-ancestry admission | `tests/retained-catchup.test.ts`: retired-checkpoint catch-up with empty events and blocked intermediate-ancestry upload after restart; mobile immutable-checkpoint and pending-ack tests with advanced main, cold checkpoint/ack/activation restart |
| `CaptureCatchupEdit`, `HandoffCatchupEdit`, `DropCatchupHandoff`, `SkipCatchupCapture`, `Crash`, `Restart` | Versioned retained-catch-up record validation, exact intermediate-tree identity check, durable edit snapshot/provenance publication, final-canonical stale-proposal handoff | `tests/retained-catchup.test.ts`: edit preservation, durable handoff, restart boundaries, original-base retention and no intermediate upload |

These mappings identify executable seams, not runtime TLA trace replay. Persistent mobile-shaped adapters exercise DataAdapter metadata barriers and actual subprocess termination; they do not establish physical iPhone suspension or power-loss durability.

## OBTS-FM-007: Diagnostic Admission (revision 23)

`OBTSDiagnosticAdmission.tla` refines `OBTS-SEC-DIAG-001`. Six report IDs share finite automatic/manual partitions within one owner/instance. Acceptance is serialized; duplicate/quota rejection, one acceptance-window expiry, independent stored-row expiry and connection enrollment are separate actions. Reusing an expired row ID produces a distinct admission token. Connection-origin claims cannot change lane at enrollment. This abstraction represents one acceptance window; executable tests cover real hourly/daily clocks and startup reconstruction.

`scripts/check-diagnostic-admission-model.mjs` runs SANY and seven checks: safety, manual-after-automatic-saturation and expiry witnesses, plus broken shared-budget, duplicate-charge, rejected-charge and connection-promotion controls. Final positive exploration: 834,689 generated / 123,712 distinct states, depth 20. Exact invariant/action witnesses and bounded exploration are required. The model starts with empty partitions and does not establish availability with saturated legacy storage, queue latency, deletion before process restart, or physical persistence.

## OBTS-FM-008: Client State Recovery (revision 79)

`OBTSClientStateRecovery.tla` refines `OBTS-PER-CLIENT-001` and `OBTS-SYNC-IMM-001`. Durable server observation, stale local state, equal server refs with different block observations, split incomparable local heads, immutable proposal identity and one crash/restart are independent facts. Local repair cannot regress the observation or rewrite the attempt; ambiguous split heads retain their existing primary evidence.

An independent lane covers a comparable split after a conflict resolution is applied: the conflicted proposal is contained in the resolution, so it must not reclaim the local Git ref, and preserved edits become a cohort on the resolution. It starts either from an open conflict or from a device already split by an earlier client, where the local ref is a strict ancestor of `local_head`. Repair fast-forwards the ref only when no attempt artifact (queue, upload or pull checkpoint, apply journal or catch-up) is present and no changed path still holds the ref's visible bytes; otherwise the split is preserved and blocked.

A third independent lane (revision 79) covers a pending applied acknowledgement whose recorded `local_main` lags the local refs. The apply moves the refs to the target under its journal, then publishes `local_main` and the pending acknowledgement and retires the journal; a concurrent writer that read the state before that publication may republish the older `local_main`. Settlement rolls the cursor forward only to a target the main ref holds with no apply journal, and keeps a foreign acknowledgement (one whose refs never reached its target) blocked. `local_main` never names a target the refs do not hold, and only an applied target is acknowledged. Ancestry, local-head agreement and journal presence are verified symbolic inputs.

`scripts/check-client-state-model.mjs` runs SANY and fourteen checks: safety, fair liveness, restarted recovery, queue-driven rollback, blanket-primary selection, attempt rewriting, equal-ref error restoration, incomparable-head replacement, settled-proposal ref restore, state following the rewound ref, repair over ancestor bytes, a missing repair (a liveness counterexample), settlement that trusts the lagging state cursor (a liveness counterexample: the acknowledgement stays latched forever after a lost update) and settlement that rolls forward to a target the refs do not hold (an `AckStateApplied` counterexample). Positive safety/liveness each explore 34,224 generated / 9,288 distinct states, depth 16. Git pointer/ancestry facts and visible-byte comparison are already verified symbolic inputs; actual object existence, ancestry and file fingerprints are exercised with real Git fixtures in `tests/client-state-authority.test.ts` and `tests/plugin-stale-proposal.test.ts`. Failed publication, immutable checkpoint bytes and later visible edits are executable obligations rather than formal filesystem claims.

Both checkers run through `npm run test:formal`; `trace/fm007-fm008-map.json` maps implementation and executable tests. That map is static documentation, not runtime trace conformance or a checker-validated proof of code equivalence.

## OBTS-FM-009: Server-Managed Vault Settings (revision 35)

`OBTSVaultSettings.tla` is a focused bounded model of root-ignore dashboard save and timestamp-only metadata overlap. It refines `OBTS-SYNC-MERGE-001`, `OBTS-SYNC-IGN-001`, `OBTS-PER-OP-001`, and `OBTS-DASH-SET-001`. Byte comparison and timestamp/YAML parsing remain verified symbolic inputs. The model records preview heads/policy IDs, prepared policy/tree identity, ref CAS and recovery, local-copy preservation, explicit valid/outside-equal merge eligibility, invalid-timestamp conflict fallback, and automatic merge rules/result pinned in the durable operation across ref movement and restart recovery.

`scripts/check-vault-settings-model.mjs` runs SANY and six TLC checks as part of `npm run test:formal`: safety explores 3,815 generated / 1,001 distinct states at depth 11; eligible merge recovery liveness explores 28 / 19 / depth 6; invalid-timestamp fallback liveness explores 8 / 5 / depth 3. The stale-save and local-delete mutants still reach their intended invariant violations. `negative/VaultSettingsRecomputeMerge.cfg` changes rules after prepare and proves that recomputing the durable merge result violates `MergeManifestPinned`. These checks do not model concrete YAML parser or byte behavior.

## OBTS-FM-011: Bridge Read Availability During Sync (revision 40)

`OBTSBridgeReadAvailability.tla` is the bounded companion for `OBTS-BRG-READ-001` (numbered FM-011 at architecture revision 40 after FM-010 went to the upload-recovery model). It separates the long-held headless sync mutex from brief SQL projection publication and body attestation. Symbolic source/row revisions stand for exact selected source revision/OID agreement. It checks pending freshness during held sync, own projected-write visibility before global sync completion, per-operation mismatch rejection with unrelated-read admission still reachable (the unrelated path's hydration is abstracted and requires executable evidence), and no admission during partial/failed publication. Negative controls bypass publication, body attestation, and authorization.

`scripts/check-bridge-read-availability.mjs` runs SANY and fourteen TLC checks: six positive configurations (two also check conditional liveness), four reachability witnesses, and four negative controls. Sync may remain held forever; fair selection and hydration still complete a healthy read. The sync-lock control must violate liveness, while publication, attestation and authorization bypasses violate their respective safety invariants. Source drift after a completed response remains legal. The largest positive configuration has eleven distinct states; these small bounds describe one read/publication cycle, not arbitrary concurrent histories. This model does not claim MVCC generations, SQL lock implementation, actual hash validation, response metadata wiring, or implementation conformance. Export retains stricter current-projection admission and embedding retains its separately modeled headless-before-body order.

## OBTS-FM-014: Atomic Rename Proposals (revision 46)

`OBTSAtomicRename.tla` refines `OBTS-SYNC-RENAME-001` and `OBTS-PER-RENAME-001`. Three finite paths A/B/C have explicit base, local, proposal, frozen-attempt and canonical trees. A local A->B move carries edited content; one crash/restart, an immutable retry, a successor B->C rename with a newer edit, and a server occupation of B exercise the key seams. The server admits a pair only when the selected base contains A and not B and the frozen target contains B and not A. Clean integration installs both endpoints; destination occupancy creates a protected conflict without changing canonical state. Invariants bind pair/base/tree/target through retries and restart, prohibit early retirement, and require complete paired installation. Content preservation assumes the immutable base, frozen tree, and protected proposal content remain available: the model does not explore Git root release or pruning, so its preservation predicate does not independently prove those roots' lifetimes. Concrete retention and cleanup require separate executable evidence. The model also abstracts Git ancestry and path validation, content-merge eligibility and algorithms, filesystem durability, capability rollout, and implementation conformance.

`OBTSRenameAuthoring.tla` is the revision-52 focused companion for `preApply` accepted-proposal rename intent, revised at revisions 62, 91, 95, 96, 102 and 108. It has separately mutable live identity, local-head, ancestry, canonical-head, target-endpoint-equality, intent, source-kind/existence, destination-occupancy, and hierarchy guards. Since revision 62 the accepted proposal may be ordinary or stale and the acknowledged target may be P itself or a merge/resolution that carries P's pair endpoints unchanged; the former target-is-P and null-recorded-base guards are replaced by endpoint equality between P and the target. Its finite blocker set models source/destination obligations and horizons, held fallback, stale intent, and blocked/confirmed successor lineage independently. A separate unrelated-work map retains its original K base while the pair advances. Accepted evidence may follow the rename event. Three-path symbolic trees represent P, the pending rename proposal, and remote edits; remote advance and proposal integration are distinct actions. The abstract merge over pair endpoints conflicts only for incompatible overlapping changes, overlays a disjoint rename while retaining the remote unrelated path, and leaves canonical content unchanged on conflict. These are design-level symbolic rules, not the Git merge algorithm. The model also checks pin-before-JSON ordering, restart recovery, and immutable frozen identity; it does not establish actual filesystem durability or production conformance. Revision 91 adds the record-time path: P is accepted before any rename, its apply starts and the pre-apply upgrade finds no pair, and a rename recorded during that apply takes P as its base, lowered to K only by endpoint evidence that an OBTS write left. The target may carry another device's change to the source, and an OBTS write may roll the source back to bytes older than P (it records a touched horizon first). Two invariants join the safety set: `SingleWriterRenameNeverConflicts` (a rename recorded during the apply of the device's own accepted commit, with no other writer and no OBTS write of other bytes, never conflicts) and `NoSilentOwnTextLoss` (rolled-back bytes never replace P's text through a clean merge). The pre-apply witnesses and the two server-side mutants keep tracing the pre-apply upgrade only. Revision 95 adds the stale-upload path: a rename recorded while a stale P still uploads is lowered from K to P's recorded proposal base R by P's own obligation on the source; P is accepted (the target may carry another device's change to the source), and the pre-apply settlement of P's cohort settles the source only where the target carries P's bytes and nothing re-based the source after P's capture (a live horizon or a reclassified obligation, after which a stale save may hold bytes older than P). A pair at R whose source settled and that meets every other guard advances to P; otherwise it keeps R. `SingleWriterRenameNeverConflicts` covers this path too (no other writer and no re-base after the capture), `NoSilentOwnTextLoss` covers the stale save, and `NoUnauthorizedBaseAdvance` requires a settled, not re-based source for this path. The path runs only in the safety check and its own checks, so every earlier check keeps its traces. Revision 96 lets the rename recorded while P uploads move the note into a folder that P and the target do not contain yet: that destination is free, not a hierarchy issue, so the pair advances to P like one into an existing folder. `SingleWriterRenameNeverConflicts` now also covers that upload-time rename on crash-free paths (the model does not re-run the pre-apply upgrade after a restart that recovered K). Its witnesses reach a clean merge and, with another device's change to the source, a protected conflict; the `mutant-new-folder-is-hierarchy-issue` negative control keeps the former refusal, integrates at K and violates `SingleWriterRenameNeverConflicts`. Revision 102 adds a successor rename made while the apply of P starts: it collapses the pending pair A->B, recorded at K while P uploaded, into A->C before or while the pre-apply upgrade evaluates it. The collapsed pair keeps A, K and its recorded events, so it is the same pair and advances to P under the same guards on its endpoints; C is a fresh name, free in P and the target. On this path the target may also carry another device's change to the source, and an OBTS write into an endpoint records a touched horizon before an editor saves older bytes. Witnesses reach a clean merge at P (the collapse lands between the pin and the durable base), a protected conflict at K with another device's change to the source, and a protected conflict at K after the stale save; the `mutant-collapsed-pair-keeps-base` negative control refuses the collapsed pair because its destination changed, integrates at K and violates `SingleWriterRenameNeverConflicts`. The path runs only in the safety check and its own checks. Revision 108 adds the capture of a pair that `preApply` kept at K because the target carries another device's change to the source: the apply of that target defers the device's endpoint and leaves an obligation there at its pre-apply authoring base P, and the next capture freezes the pair with that cohort. The endpoint takes the older of its obligation base and the pair base, and the frozen pair takes the proposal's base. Two invariants join the safety set: `SyncNeverStopsOnOwnIntent` (the device never writes a frozen intent its own reader rejects) and `CapturedBaseNotNewerThanPair` (the proposal and its frozen pair carry one base, never newer than the pending pair's base). The witness reaches one protected conflict at K with canonical content unchanged; the `mutant-capture-ignores-pair-base` negative control keeps the former capture (proposal at P, pair at K), so the reader rejects the intent and it violates `SyncNeverStopsOnOwnIntent`; the `mutant-reader-accepts-two-bases` control lets the reader accept that intent, and the proposal claims P, which violates `CapturedBaseNotNewerThanPair`. The symbolic merge makes any change to the source by another device a conflict, so the model does not distinguish a line-disjoint merge from a conflict; the tests do. The path runs only in the safety check and its own checks.

`npm run test:formal:atomic-rename` runs SANY and 81 TLC checks: the existing nine-check atomic-pair family unchanged and 72 authoring-companion checks. The companion checks positive safety and reachability for own-only integration, acceptance after rename, restart, remote disjoint merge and overlap conflict, and a stale proposal accepted through a merge whose pair base still advances to P and integrates cleanly; separately reach and safely exhaust each of the 10 invalid accepted/tree guards; separately reach and safely exhaust all 10 endpoint blocker classes and frozen/touched-horizon cases; challenge seven mutants for missing live identity, omitted endpoint equality, omitted endpoint evidence, dropped unrelated base, frozen rebind, canonical mutation on conflict, and loss of remote unrelated content; and, for the record-time path, reach a single-writer merge, a remote disjoint merge, a remote overlap conflict and a rollback conflict, and challenge two mutants: keeping today's `local_main` fallback must break `SingleWriterRenameNeverConflicts`, and ignoring the rollback evidence must break `NoSilentOwnTextLoss`; and, for the stale-upload path, reach a single-writer merge at P, a remote disjoint merge, a conflict at R when the target carries another device's change to the source, and a conflict at R after a re-base, and challenge two mutants: keeping today's refusal must break `SingleWriterRenameNeverConflicts`, and settling despite the re-base must break `NoSilentOwnTextLoss`. The runner enforces expected invariant outcomes, named action witnesses, minimum state/depth evidence, and at most 10,000 distinct states per check. TLC 2.19 evidence (revision 91, safety and stale-upload path re-measured at revision 95): authoring safety 445 generated / 215 distinct / depth 9; own-only merge 24/5, accepted-after-rename 18/6, durable rebase crash/restart 39/6, remote disjoint merge 40/6, remote overlap conflict 41/6, stale merged-acceptance rebase 24/5, unrelated-base-retaining merge 24/5. Each invalid guard witness reached at 8 distinct states / depth 3 and its safety matrix passed at 175/9; each endpoint-blocker witness likewise reached at 8/3 and its safety matrix passed at 175/9; touched horizon passed at 175/9 and frozen capture at 173/9. All seven mutants produced their designated invariant failure (live identity 49/5; endpoint equality 49/5; endpoint evidence 47/5; dropped unrelated base 20/4; frozen rebind 22/4; conflict canonical mutation 41/6; dropped remote unrelated path 40/6). Record-time path: single-writer merge 37/4, remote disjoint merge 65/5, remote overlap conflict 32/4, rollback conflict 61/5; the `local_main`-fallback mutant failed `SingleWriterRenameNeverConflicts` at 33/4 and the evidence-ignoring mutant failed `NoSilentOwnTextLoss` at 67/5. Stale-upload path: single-writer merge at P 89/5, remote disjoint merge 137/6, remote-source conflict at R 85/5, re-based conflict at R 133/6; the keep-recorded-base mutant failed `SingleWriterRenameNeverConflicts` at 86/5 and the re-base-ignoring mutant failed `NoSilentOwnTextLoss` at 137/6. The existing atomic-pair family retained its previous results (safety 286/108/depth 12, four witnesses, four mutants). The finite model abstracts Git ancestry, tree validity and merge policy into symbolic predicates/content values; it is not an unbounded synchronization proof.

`OBTSRenameFallback.tla` is the revision-56 focused fallback companion. It starts from a recorded pending pair with nondeterministic clean or ambiguous evidence, frozen or unfrozen state, pair base K or blocked-successor predecessor P (with P inside or outside canonical history), an unchanged or recreated source, and an optional legacy persisted latch. Remote edits to the source and occupation of the destination interleave freely before integration. Clean evidence hands off to the FM-014 pair path; ambiguous unfrozen evidence degrades to ordinary delete/add obligations at the pair base, or at K when a predecessor P is not in canonical history, then captures, is admitted, and integrates through a symbolic per-path three-way merge; a divergence becomes a protected conflict that the dashboard resolves either way. Frozen ambiguous evidence waits for a retryable root-policy restore and is never degraded. The model has no general stutter step, so TLC deadlock checking proves every unsettled state can progress. Invariants: no latch after upgrade, only ambiguous unfrozen evidence degrades, degraded base not newer than the pair base, server admits the fallback base, no silent loss of local or remote endpoint content on a merged result, and canonical state unchanged on conflict. `npm run test:formal:atomic-rename` adds 14 checks for it (102 in total): safety 762 generated / 432 distinct / depth 9 with deadlock checking; seven witnesses (degraded merge 236/5, remote-edit conflict 288/6, dashboard resolution 332/7, recreated source merge 263/5, predecessor-base fallback 236/5, legacy upgrade 293/6, frozen retry 191/4); and six mutants that fail their designated invariant (latch 28/2, no migration 29/2, newer base causing silent loss 343/6 and violating the base bound 28/2, no predecessor fallback rejected by the server 173/4, frozen degrade 46/2). It abstracts Git ancestry into two symbolic bases, treats K and P as having the same endpoint shape, and does not model watcher event ordering, capture cohorts, or implementation conformance.

| Boundary | Implementation | Executable evidence |
| --- | --- | --- |
| Watcher relation and capture | `recordLocalRenameHint`, `queueStaleCohort`, `degradeRenamePairs`, and `createStaleCohortCommit` in the shared plugin core | `tests/plugin-stale-proposal.test.ts`: registered watcher retry, pinned capture, chain collapse, source recreation, folder/overlap/blocked-successor fallback and legacy latch migration |
| Immutable multipart/chunk request | `uploadQueuedCommit`, upload checkpoints, and terminal handoff in the shared plugin core | Paired queue mismatch, both transports, stranded capture and terminal restart cases in `tests/plugin-stale-proposal.test.ts`; existing checkpoint matrix in `tests/plugin-upload-recovery.test.ts` |
| Admission and merge | `src/shared/validators.ts`, `src/server/syncService.ts`, `src/server/gitService.ts`, and `src/server/chunkTransferService.ts` | `tests/server-stale-proposal.test.ts`: explicit-pair admission, low-similarity/semantic/binary moves, retries, collisions and paired resolution |
| Crash/restart and conflict handoff | Client protected provenance and server admitted pair recovery | Client successor/restart cases and server interrupted-admission/corrupt-evidence cases in the stale-proposal suites |

This table maps intended boundaries to source and executable regressions; it does not establish automatic trace conformance between the implementation and TLC.
