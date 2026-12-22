---- MODULE OBTSRenameAuthoring ----
EXTENDS Naturals, FiniteSets, TLC

\* OBTS-FM-014 companion, architecture revisions 52, 62, 91, 95, 96, 102 and 108. Symbolic guards, evidence, and three-path trees.
\* Revision 62: the accepted proposal may be ordinary or stale, and target C may be P itself
\* ("verbatim") or a merge/resolution that carries P's endpoints ("stale-merged"); the guard is
\* endpoint equality between P and C, not C = P with a null recorded base.
\* Revision 91: a rename recorded while local_head is an accepted, not yet applied own commit P
\* (the apply of P is running and its pre-apply upgrade already ran without the pair) takes P
\* as its base at record time, lowered only by endpoint evidence that an OBTS write left. With
\* one writer that rename never conflicts; an OBTS write that rolled the source back keeps the
\* older base so the server never merges the rolled-back bytes over P.
\* Revision 95: a rename recorded while a stale P still uploads is lowered from K to P's
\* recorded proposal base R by P's own obligation on the source. The pre-apply settlement of
\* P's cohort ends that doubt unless the source was re-based after P's capture (a live horizon
\* or a reclassified obligation, after which a stale save may hold bytes older than P); a
\* settled source lets the pair advance from R to P.
\* Revision 96: a rename or move into a folder that P and C do not contain yet has a free
\* destination, not a hierarchy issue; the pair advances like one into an existing folder. The
\* mutant keeps the old refusal: the pair stays at K and the single writer conflicts with P.
\* Revision 102: a successor rename recorded while the apply of P starts collapses the
\* pending pair A->B into A->C before the pre-apply advance is durable. The collapsed pair
\* keeps A, K and its events, so it is the same pair and advances to P under the same
\* guards on its endpoints. Another device's change to A, or an OBTS write into an endpoint
\* that a stale editor save follows, keeps K. The mutant refuses the collapsed pair because
\* its destination changed: it stays at K and the single writer conflicts with P.
\* Revision 108: the capture of a pair that preApply kept at K because the target carries
\* another device's change to the source. The apply of that target leaves an obligation on an
\* endpoint at its pre-apply authoring base P; the endpoint takes the older of that base and
\* the pair base, so the frozen proposal and its pair carry K. The first mutant keeps the old
\* capture: the proposal takes P, the pair keeps K, the reader rejects the intent and sync
\* stops. The second mutant lets the reader accept that intent: the proposal claims P, newer
\* than the pair base.
CONSTANT Mutation
Paths == {"source", "destination", "unrelated"}
Blockers == {"obligation-source", "obligation-destination", "horizon-source",
  "horizon-destination", "held-source", "held-destination", "stale-source",
  "stale-destination", "blocked-successor", "confirmed-successor"}
K == "K"
P == "P"
R == "R"
NoBase == "none"
KTree == [p \in Paths |-> IF p = "source" THEN "old" ELSE IF p = "unrelated" THEN "base" ELSE "absent"]
PTree == [KTree EXCEPT !["source"] = "P-source"]
ProposalTree == [PTree EXCEPT !["source"] = "absent", !["destination"] = "renamed"]
RemoteDisjointTree == [PTree EXCEPT !["unrelated"] = "remote"]
RemoteOverlapTree == [PTree EXCEPT !["source"] = "remote-source"]
RolledBackProposalTree == [ProposalTree EXCEPT !["destination"] = "rolled-back"]
StaleMergedTree == [PTree EXCEPT !["unrelated"] = "merged"]
AcceptedTree(kind) == CASE kind = "stale-merged" -> StaleMergedTree
  [] kind = "remote-source" -> RemoteOverlapTree
  [] OTHER -> PTree
VARIABLES phase, liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
  targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
  pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
  endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
  canonicalTree, proposalTree, conflictSnapshot, remoteAdvanced, remoteKind,
  integrationResult, acceptedAtEvent, renamedDuringApply,
  renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
  destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture
vars == <<phase, liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
  targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
  pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
  endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
  canonicalTree, proposalTree, conflictSnapshot, remoteAdvanced, remoteKind,
  integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* The destination's parent folder in P and C: an existing folder, or one the
\* rename creates ("new"). Only the mutant counts a new folder as a hierarchy issue.
ParentClear(parent) == parent = "existing"
  \/ (parent = "new" /\ Mutation # "mutant-new-folder-is-hierarchy-issue")

\* Ancestry of the three bases: R (a stale P's recorded base) precedes K precedes P.
RankOf(b) == CASE b = R -> 0 [] b = K -> 1 [] OTHER -> 2
NoNewer(a, b) == RankOf(a) <= RankOf(b)
Oldest(a, b) == IF NoNewer(a, b) THEN a ELSE b
NoCapture == [obligation |-> NoBase, base |-> NoBase, pairBase |-> NoBase]

\* Revision 108 path: it runs in the safety check and its own checks only.
KeptCaptureMutants == {"mutant-capture-ignores-pair-base", "mutant-reader-accepts-two-bases"}
KeptCaptureChecks == {"reach-kept-pair-capture-conflict"} \cup KeptCaptureMutants

Init ==
  /\ phase = "pending"
  /\ liveQueueIdentity = FALSE /\ localHeadP = FALSE /\ pAncestor = FALSE
  /\ pNotCanonical = FALSE /\ targetEndpointsMatchP = FALSE /\ acceptKind = "none"
  /\ intentConsistent = FALSE /\ pairBase = K /\ frozen = FALSE
  /\ frozenBase = NoBase /\ pinnedBases = {K} /\ durableBase = K
  /\ sourceRegular = "unknown" /\ destinationFree = FALSE /\ hierarchyClear = FALSE
  /\ endpointBlockers = {} /\ touchedHorizon = {}
  /\ unrelatedEvidence = [p \in Paths |-> IF p = "unrelated" THEN K ELSE NoBase]
  /\ crashed = FALSE /\ restarted = FALSE
  /\ canonicalTree = KTree /\ proposalTree = ProposalTree
  /\ conflictSnapshot = KTree /\ remoteAdvanced = FALSE /\ remoteKind = "none"
  /\ integrationResult = "pending" /\ acceptedAtEvent = FALSE
  /\ renamedDuringApply = FALSE
  /\ renamedDuringStaleUpload = FALSE /\ rebasedAfterCapture = FALSE
  /\ ownCohortSettled = FALSE
  /\ destinationParent = "existing" /\ renamedBeforeAcceptance = FALSE
  /\ successorCollapsed = FALSE /\ keptCapture = NoCapture

AcceptProposal ==
  /\ phase = "pending" /\ Mutation # "reach-accepted-after-rename"
  /\ liveQueueIdentity' = TRUE /\ localHeadP' = TRUE /\ pAncestor' = TRUE
  /\ pNotCanonical' = TRUE /\ targetEndpointsMatchP' = TRUE
  /\ acceptKind' \in {"verbatim", "stale-merged"}
  /\ intentConsistent' = TRUE /\ sourceRegular' = "regular"
  /\ destinationFree' = TRUE /\ hierarchyClear' = TRUE
  /\ canonicalTree' = AcceptedTree(acceptKind') /\ conflictSnapshot' = AcceptedTree(acceptKind')
  /\ acceptedAtEvent' = TRUE /\ phase' = "accepted"
  /\ UNCHANGED <<pairBase, frozen, frozenBase, pinnedBases, durableBase,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    proposalTree, remoteAdvanced, remoteKind, integrationResult, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* The rename may move the note into a folder P does not contain yet.
RecordRenameBeforeAcceptance ==
  /\ phase = "pending" /\ sourceRegular' = "regular"
  /\ destinationParent' \in {"existing", "new"}
  /\ destinationFree' = TRUE /\ hierarchyClear' = ParentClear(destinationParent')
  /\ renamedBeforeAcceptance' = TRUE
  /\ phase' = "rename-recorded"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, endpointBlockers, touchedHorizon, unrelatedEvidence,
    crashed, restarted, canonicalTree, proposalTree, conflictSnapshot,
    remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled, successorCollapsed, keptCapture>>

\* These witnesses and mutants trace the pre-apply upgrade; the record-time
\* path below has its own witnesses and mutants.
PreApplyUpgradeChecks == {"reach-rebase-merge", "reach-accepted-after-rename",
  "reach-crash-restart", "reach-own-only-merge", "reach-remote-disjoint-merge",
  "reach-remote-overlap-conflict", "reach-stale-merged-rebase",
  "reach-unrelated-evidence-retained", "mutant-conflict-mutates-canonical",
  "mutant-drop-remote-unrelated"}

\* P is accepted before any rename; its apply starts and the pre-apply upgrade
\* finds no pair. local_head = P is the device's own accepted head while
\* local_main still names K. The target may carry another device's change to
\* the source ("remote-source"): a second writer, merged by the server.
AcceptBeforeRename ==
  /\ phase = "pending" /\ Mutation \notin PreApplyUpgradeChecks
  /\ liveQueueIdentity' = TRUE /\ localHeadP' = TRUE /\ pAncestor' = TRUE
  /\ pNotCanonical' = TRUE /\ intentConsistent' = TRUE
  /\ acceptKind' \in {"verbatim", "stale-merged", "remote-source"}
  /\ targetEndpointsMatchP' = (acceptKind' # "remote-source")
  /\ sourceRegular' = "regular" /\ destinationFree' = TRUE /\ hierarchyClear' = TRUE
  /\ canonicalTree' = AcceptedTree(acceptKind') /\ conflictSnapshot' = AcceptedTree(acceptKind')
  /\ remoteAdvanced' = (acceptKind' = "remote-source")
  /\ remoteKind' = IF acceptKind' = "remote-source" THEN "overlap" ELSE "none"
  /\ acceptedAtEvent' = TRUE /\ phase' = "applying-own"
  /\ UNCHANGED <<pairBase, frozen, frozenBase, pinnedBases, durableBase,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    proposalTree, integrationResult, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* An OBTS write of bytes older than P into the source (a rollback) leaves
\* endpoint evidence at K before it writes; the file the user then renames
\* holds the rolled-back bytes, not P's.
ObtsRollsBackSource ==
  /\ phase = "applying-own" /\ touchedHorizon = {}
  /\ touchedHorizon' = {"source"} /\ proposalTree' = RolledBackProposalTree
  /\ UNCHANGED <<phase, liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, unrelatedEvidence, crashed, restarted, canonicalTree,
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent,
    renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* The rename recorded during the apply takes the own accepted head P, lowered
\* to K by overlapping OBTS-write evidence. The mutants keep today's K
\* fallback or ignore the evidence. The base is pinned in the same publication.
RecordRenameDuringApply ==
  /\ phase = "applying-own"
  /\ LET recorded == CASE Mutation = "mutant-rename-local-main-base" -> K
           [] touchedHorizon # {} /\ Mutation # "mutant-ignore-write-evidence" -> K
           [] OTHER -> P
     IN /\ pairBase' = recorded /\ durableBase' = recorded
        /\ pinnedBases' = pinnedBases \cup {recorded}
        /\ phase' = IF recorded = P THEN "rebased" ELSE "recorded-at-k"
  /\ renamedDuringApply' = TRUE
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase,
    sourceRegular, destinationFree, hierarchyClear, endpointBlockers, touchedHorizon,
    unrelatedEvidence, crashed, restarted, canonicalTree, proposalTree,
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* Revision 102 path: it runs in the safety check and its own witnesses and
\* mutant only, so every earlier check keeps its traces.
CollapseChecks == {"reach-collapsed-rename-merge",
  "reach-collapsed-rename-remote-source-conflict",
  "reach-collapsed-rename-stale-save-conflict", "mutant-collapsed-pair-keeps-base"}

\* On the revision 102 path the target may also carry another device's change
\* to the source ("remote-source"): a second writer, merged by the server.
AcceptAfterRename ==
  /\ phase = "rename-recorded"
  /\ liveQueueIdentity' = TRUE /\ localHeadP' = TRUE /\ pAncestor' = TRUE
  /\ pNotCanonical' = TRUE
  /\ acceptKind' \in {"verbatim", "stale-merged"} \cup
       (IF Mutation \in {"none"} \cup CollapseChecks \cup KeptCaptureChecks THEN {"remote-source"} ELSE {})
  /\ targetEndpointsMatchP' = (acceptKind' # "remote-source")
  /\ remoteAdvanced' = (acceptKind' = "remote-source")
  /\ remoteKind' = IF acceptKind' = "remote-source" THEN "overlap" ELSE "none"
  /\ intentConsistent' = TRUE /\ canonicalTree' = AcceptedTree(acceptKind')
  /\ conflictSnapshot' = AcceptedTree(acceptKind') /\ acceptedAtEvent' = FALSE
  /\ phase' = "accepted-after-rename"
  /\ UNCHANGED <<sourceRegular, destinationFree, hierarchyClear, pairBase,
    frozen, frozenBase, pinnedBases, durableBase, endpointBlockers,
    touchedHorizon, unrelatedEvidence, crashed, restarted, proposalTree,
    integrationResult, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

InvalidateSelectedGuard ==
  /\ phase = "accepted"
  /\ Mutation \in {"case-live-identity", "case-local-head", "case-not-ancestor",
    "case-already-canonical", "case-target-endpoint-differs",
    "case-intent-mismatch", "case-source-missing", "case-source-nonfile",
    "case-destination-occupied", "case-hierarchy-invalid", "mutant-omit-live-identity",
    "mutant-omit-endpoint-equality"}
  /\ liveQueueIdentity' = IF Mutation \in {"case-live-identity", "mutant-omit-live-identity"}
       THEN FALSE ELSE liveQueueIdentity
  /\ localHeadP' = IF Mutation = "case-local-head" THEN FALSE ELSE localHeadP
  /\ pAncestor' = IF Mutation = "case-not-ancestor" THEN FALSE ELSE pAncestor
  /\ pNotCanonical' = IF Mutation = "case-already-canonical" THEN FALSE ELSE pNotCanonical
  /\ targetEndpointsMatchP' = IF Mutation \in {"case-target-endpoint-differs", "mutant-omit-endpoint-equality"}
       THEN FALSE ELSE targetEndpointsMatchP
  /\ intentConsistent' = IF Mutation = "case-intent-mismatch" THEN FALSE ELSE intentConsistent
  /\ sourceRegular' = CASE Mutation = "case-source-missing" -> "missing"
      [] Mutation = "case-source-nonfile" -> "nonregular"
      [] OTHER -> sourceRegular
  /\ destinationFree' = IF Mutation = "case-destination-occupied" THEN FALSE ELSE destinationFree
  /\ hierarchyClear' = IF Mutation = "case-hierarchy-invalid" THEN FALSE ELSE hierarchyClear
  /\ phase' = IF Mutation \in {"mutant-omit-live-identity", "mutant-omit-endpoint-equality"}
       THEN "accepted" ELSE "guard-invalid"
  /\ UNCHANGED <<acceptKind, pairBase, frozen, frozenBase, pinnedBases, durableBase,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    canonicalTree, proposalTree, conflictSnapshot, remoteAdvanced, remoteKind,
    integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

AddEndpointEvidence ==
  /\ phase = "accepted"
  /\ (Mutation \in Blockers \/ Mutation = "mutant-omit-endpoint-evidence")
  /\ endpointBlockers' = IF Mutation \in Blockers THEN {Mutation} ELSE {"obligation-source"}
  /\ phase' = "evidence-blocked"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    touchedHorizon, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

AddTouchedHorizon ==
  /\ phase = "accepted" /\ Mutation = "case-touched-horizon"
  /\ touchedHorizon' = {"source", "destination"}
  /\ phase' = "horizon-blocked"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

AuthoringGuard == liveQueueIdentity /\ localHeadP /\ pAncestor /\ pNotCanonical
  /\ targetEndpointsMatchP /\ intentConsistent
EndpointTreeValid == sourceRegular = "regular" /\ destinationFree /\ hierarchyClear
NoEndpointEvidence == endpointBlockers = {} /\ touchedHorizon = {}
\* The mutant refuses a pair whose destination a successor rename changed.
MayRebase == AuthoringGuard /\ EndpointTreeValid /\ NoEndpointEvidence
  /\ pairBase = K /\ ~frozen
  /\ ~(successorCollapsed /\ Mutation = "mutant-collapsed-pair-keeps-base")

\* A successor rename A->B then B->C, recorded while the apply of P starts,
\* collapses the pending pair into A->C before or while preApply evaluates it.
\* The pair keeps A, its base and its events; C is a fresh name, free in P and
\* in the target, so the endpoint tree stays valid.
CollapseSuccessorRename ==
  /\ phase \in {"accepted-after-rename", "base-pinned"} /\ renamedBeforeAcceptance
  /\ ~successorCollapsed /\ Mutation \in {"none"} \cup CollapseChecks
  /\ successorCollapsed' = TRUE
  /\ UNCHANGED <<phase, liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    canonicalTree, proposalTree, conflictSnapshot, remoteAdvanced, remoteKind,
    integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, keptCapture>>

\* An OBTS write into the collapsed pair's endpoint records a touched horizon
\* before it writes; an editor still showing older bytes then saves them.
StaleSaveOverCollapsedPair ==
  /\ phase = "accepted-after-rename" /\ successorCollapsed /\ touchedHorizon = {}
  /\ Mutation \in {"none"} \cup CollapseChecks
  /\ touchedHorizon' = {"destination"} /\ proposalTree' = RolledBackProposalTree
  /\ UNCHANGED <<phase, liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, unrelatedEvidence, crashed, restarted, canonicalTree,
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent,
    renamedDuringApply, renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* Revision 95 path: it runs in the safety check and its own witnesses and
\* mutants only, so every earlier check keeps its traces.
StaleUploadRenameChecks == {"reach-stale-upload-rename-merge",
  "reach-stale-upload-rename-remote-disjoint-merge",
  "reach-stale-upload-rename-remote-source-conflict",
  "reach-stale-upload-rename-rebased-conflict",
  "mutant-stale-upload-keep-recorded-base", "mutant-stale-upload-ignore-rebase"}

\* A stale P (recorded base R, older than local_main K) is uploading. The user
\* renames the source and keeps typing on the same line in the destination; P's
\* own obligation on the source lowers the pair base from K to R.
RecordRenameDuringStaleUpload ==
  /\ phase = "pending" /\ Mutation \in {"none"} \cup StaleUploadRenameChecks
  /\ pairBase' = R /\ durableBase' = R /\ pinnedBases' = pinnedBases \cup {R}
  /\ renamedDuringStaleUpload' = TRUE /\ phase' = "stale-uploading"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase,
    sourceRegular, destinationFree, hierarchyClear, endpointBlockers, touchedHorizon,
    unrelatedEvidence, crashed, restarted, canonicalTree, proposalTree,
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent,
    renamedDuringApply, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* After P's capture an OBTS write re-based the source (a live horizon, or an
\* obligation reclassified since the capture) and an editor still showing older
\* bytes saved them: the renamed note holds bytes older than P.
StaleSaveAfterCapture ==
  /\ phase \in {"stale-uploading", "stale-accepted"} /\ ~rebasedAfterCapture
  /\ rebasedAfterCapture' = TRUE /\ proposalTree' = RolledBackProposalTree
  /\ UNCHANGED <<phase, liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    canonicalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply, renamedDuringStaleUpload, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* The server accepts P durably. Target C carries P's source unless another
\* device changed it ("remote-source").
AcceptStaleUpload ==
  /\ phase = "stale-uploading"
  /\ liveQueueIdentity' = TRUE /\ localHeadP' = TRUE /\ pAncestor' = TRUE
  /\ pNotCanonical' = TRUE /\ intentConsistent' = TRUE
  /\ acceptKind' \in {"verbatim", "stale-merged", "remote-source"}
  /\ targetEndpointsMatchP' = (acceptKind' # "remote-source")
  /\ sourceRegular' = "regular" /\ destinationFree' = TRUE /\ hierarchyClear' = TRUE
  /\ canonicalTree' = AcceptedTree(acceptKind') /\ conflictSnapshot' = AcceptedTree(acceptKind')
  /\ remoteAdvanced' = (acceptKind' = "remote-source")
  /\ remoteKind' = IF acceptKind' = "remote-source" THEN "overlap" ELSE "none"
  /\ acceptedAtEvent' = FALSE /\ phase' = "stale-accepted"
  /\ UNCHANGED <<pairBase, frozen, frozenBase, pinnedBases, durableBase,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    proposalTree, integrationResult, renamedDuringApply, renamedDuringStaleUpload,
    rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* preApply: P's cohort path (the source) settles only where C carries P's
\* bytes and nothing re-based it after P's capture; a pair at R whose source
\* settled and that meets every other guard advances to P. The mutants keep
\* today's refusal or settle despite the re-base.
SettleStaleCohortAndAdvance ==
  /\ phase = "stale-accepted"
  /\ LET settled == targetEndpointsMatchP /\
           (~rebasedAfterCapture \/ Mutation = "mutant-stale-upload-ignore-rebase")
         advance == settled /\ pairBase = R /\ ~frozen /\ AuthoringGuard
           /\ EndpointTreeValid /\ NoEndpointEvidence
           /\ Mutation # "mutant-stale-upload-keep-recorded-base"
     IN /\ ownCohortSettled' = settled
        /\ pairBase' = IF advance THEN P ELSE pairBase
        /\ durableBase' = IF advance THEN P ELSE durableBase
        /\ pinnedBases' = IF advance THEN pinnedBases \cup {P} ELSE pinnedBases
        /\ phase' = IF advance THEN "rebased" ELSE "stale-kept"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase,
    sourceRegular, destinationFree, hierarchyClear, endpointBlockers, touchedHorizon,
    unrelatedEvidence, crashed, restarted, canonicalTree, proposalTree,
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent,
    renamedDuringApply, renamedDuringStaleUpload, rebasedAfterCapture,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* preApply refuses the advance (only the mutant reaches this with a single
\* writer): the pair keeps K and the next proposal integrates at K.
KeepPairBaseAfterRename ==
  /\ phase = "accepted-after-rename" /\ ~MayRebase
  /\ phase' = "kept-after-rename"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    canonicalTree, proposalTree, conflictSnapshot, remoteAdvanced, remoteKind,
    integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

PinNewBase ==
  /\ phase \in {"accepted", "accepted-after-rename", "evidence-blocked",
    "horizon-blocked", "guard-invalid", "restarted", "frozen"}
  /\ pairBase = K /\ ~frozen
  /\ CASE Mutation = "mutant-omit-live-identity" ->
         localHeadP /\ pAncestor /\ pNotCanonical /\ targetEndpointsMatchP /\ intentConsistent
       [] Mutation = "mutant-omit-endpoint-equality" ->
         liveQueueIdentity /\ localHeadP /\ pAncestor /\ pNotCanonical /\ intentConsistent
       [] OTHER -> AuthoringGuard
  /\ EndpointTreeValid
  /\ IF Mutation = "mutant-omit-endpoint-evidence" THEN TRUE ELSE NoEndpointEvidence
  /\ pinnedBases' = pinnedBases \cup {P}
  /\ phase' = "base-pinned"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    durableBase, sourceRegular, destinationFree, hierarchyClear, endpointBlockers,
    touchedHorizon, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

PersistNewBase ==
  /\ phase = "base-pinned" /\ P \in pinnedBases
  /\ (MayRebase \/ Mutation \in {"mutant-omit-live-identity",
      "mutant-omit-endpoint-evidence", "mutant-drop-unrelated-evidence",
      "mutant-omit-endpoint-equality"})
  /\ pairBase' = P /\ durableBase' = P /\ phase' = "rebased"
  /\ IF Mutation = "mutant-drop-unrelated-evidence"
       THEN unrelatedEvidence' = [unrelatedEvidence EXCEPT !["unrelated"] = NoBase]
       ELSE unrelatedEvidence' = unrelatedEvidence
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase, pinnedBases,
    sourceRegular, destinationFree, hierarchyClear, endpointBlockers,
    touchedHorizon, crashed, restarted, canonicalTree, proposalTree,
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

FreezePair ==
  /\ phase \in {"accepted", "accepted-after-rename"}
  /\ ~frozen /\ frozen' = TRUE /\ frozenBase' = pairBase /\ phase' = "frozen"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, pinnedBases,
    durableBase, sourceRegular, destinationFree, hierarchyClear, endpointBlockers,
    touchedHorizon, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

RebindFrozenMutant ==
  /\ Mutation = "mutant-rebind-frozen" /\ phase = "frozen"
  /\ pinnedBases' = pinnedBases \cup {P}
  /\ pairBase' = P /\ durableBase' = P /\ phase' = "rebased"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase,
    sourceRegular, destinationFree, hierarchyClear, endpointBlockers,
    touchedHorizon, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

Crash ==
  /\ phase \in {"base-pinned", "rebased", "frozen"} /\ ~crashed
  /\ crashed' = TRUE /\ phase' = "crashed"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

Restart ==
  /\ crashed /\ ~restarted
  /\ restarted' = TRUE /\ pairBase' = durableBase /\ phase' = "restarted"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* A captured proposal integrates at its frozen base; before capture the pair base stands.
ProposalBase == IF keptCapture.base # NoBase THEN keptCapture.base ELSE pairBase
BaseForProposal == IF ProposalBase = P THEN PTree ELSE KTree
PairConflict == \E p \in {"source", "destination"}:
  canonicalTree[p] # BaseForProposal[p]
    /\ proposalTree[p] # BaseForProposal[p]
    /\ canonicalTree[p] # proposalTree[p]

RemoteAdvanceDisjoint ==
  /\ phase \in {"rebased", "restarted"} /\ ~remoteAdvanced
  /\ canonicalTree' = RemoteDisjointTree /\ conflictSnapshot' = RemoteDisjointTree
  /\ remoteAdvanced' = TRUE /\ remoteKind' = "disjoint" /\ phase' = "remote-advanced"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    proposalTree, integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

RemoteAdvanceOverlap ==
  /\ phase \in {"rebased", "restarted"} /\ ~remoteAdvanced
  /\ canonicalTree' = RemoteOverlapTree /\ conflictSnapshot' = RemoteOverlapTree
  /\ remoteAdvanced' = TRUE /\ remoteKind' = "overlap" /\ phase' = "remote-advanced"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    proposalTree, integrationResult, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

\* Every variable except phase and keptCapture.
CaptureFrame == <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
  targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
  pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
  endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
  canonicalTree, proposalTree, conflictSnapshot, remoteAdvanced, remoteKind,
  integrationResult, acceptedAtEvent, renamedDuringApply,
  renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
  destinationParent, renamedBeforeAcceptance, successorCollapsed>>

\* The apply of the target, which carries another device's change to the source,
\* defers the device's endpoint and leaves an obligation at its pre-apply
\* authoring base: the device's own accepted P.
ApplyDefersKeptEndpoint ==
  /\ phase = "kept-after-rename" /\ acceptKind = "remote-source" /\ pairBase = K
  /\ Mutation \in {"none"} \cup KeptCaptureChecks
  /\ keptCapture.obligation = NoBase
  /\ keptCapture' = [keptCapture EXCEPT !.obligation = P]
  /\ UNCHANGED phase /\ UNCHANGED CaptureFrame

\* The next capture freezes the pair with the cohort. The endpoint takes the
\* older of its obligation base and the pair base, and the pair takes the
\* proposal's base. The mutants keep the obligation base for the proposal and
\* the pair base for the pair; the reader rejects that intent unless the second
\* mutant accepts it.
CaptureKeptPair ==
  /\ phase = "kept-after-rename" /\ keptCapture.obligation # NoBase
  /\ keptCapture.base = NoBase
  /\ LET proposal == IF Mutation \in KeptCaptureMutants THEN keptCapture.obligation
           ELSE Oldest(keptCapture.obligation, pairBase)
         frozenPair == IF Mutation \in KeptCaptureMutants THEN pairBase ELSE proposal
     IN /\ keptCapture' = [keptCapture EXCEPT !.base = proposal, !.pairBase = frozenPair]
        /\ phase' = IF proposal = frozenPair \/ Mutation = "mutant-reader-accepts-two-bases"
             THEN "kept-captured" ELSE "stopped"
  /\ UNCHANGED CaptureFrame

IntegrateProposal ==
  /\ phase \in {"rebased", "restarted", "remote-advanced", "recorded-at-k", "stale-kept",
    "kept-after-rename", "kept-captured"}
  /\ integrationResult = "pending"
  /\ IF PairConflict
       THEN /\ integrationResult' = "conflict"
            /\ canonicalTree' = IF Mutation = "mutant-conflict-mutates-canonical"
                 THEN proposalTree ELSE canonicalTree
            /\ phase' = "conflict"
       ELSE /\ integrationResult' = "merged"
            /\ canonicalTree' = IF Mutation = "mutant-drop-remote-unrelated"
                 /\ remoteKind = "disjoint"
                 THEN proposalTree
                 ELSE [proposalTree EXCEPT !["unrelated"] = canonicalTree["unrelated"]]
            /\ phase' = "integrated"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, acceptedAtEvent, renamedDuringApply,
    renamedDuringStaleUpload, rebasedAfterCapture, ownCohortSettled,
    destinationParent, renamedBeforeAcceptance, successorCollapsed, keptCapture>>

Next == AcceptProposal \/ RecordRenameBeforeAcceptance \/ AcceptAfterRename
  \/ InvalidateSelectedGuard \/ AddEndpointEvidence \/ AddTouchedHorizon
  \/ PinNewBase \/ PersistNewBase \/ FreezePair
  \/ RebindFrozenMutant \/ Crash \/ Restart \/ RemoteAdvanceDisjoint
  \/ RemoteAdvanceOverlap \/ IntegrateProposal \/ AcceptBeforeRename
  \/ ObtsRollsBackSource \/ RecordRenameDuringApply \/ RecordRenameDuringStaleUpload
  \/ StaleSaveAfterCapture \/ AcceptStaleUpload \/ SettleStaleCohortAndAdvance
  \/ KeepPairBaseAfterRename \/ CollapseSuccessorRename \/ StaleSaveOverCollapsedPair
  \/ ApplyDefersKeptEndpoint \/ CaptureKeptPair
  \/ UNCHANGED vars

OwnHeadAccepted == liveQueueIdentity /\ localHeadP /\ pAncestor /\ pNotCanonical
  /\ intentConsistent
NoUnauthorizedBaseAdvance == pairBase = P =>
  (IF renamedDuringApply THEN OwnHeadAccepted ELSE AuthoringGuard)
  /\ EndpointTreeValid /\ NoEndpointEvidence
  /\ (renamedDuringStaleUpload => ownCohortSettled /\ ~rebasedAfterCapture)
BasePinPrecedesDurableIntent == durableBase = P => P \in pinnedBases
FrozenAttemptNeverRebound == frozen => pairBase = frozenBase
RestartRestoresDurableBase == restarted => pairBase = durableBase
UnrelatedEvidenceBaseRetained == unrelatedEvidence["unrelated"] = K
NoFalseOwnOnlyConflict == ~remoteAdvanced /\ pairBase = P
  /\ phase \in {"integrated", "conflict"} => integrationResult = "merged"
RemoteUnrelatedSurvivesMerge == integrationResult = "merged" /\ remoteKind = "disjoint"
  => canonicalTree["unrelated"] = "remote"
CanonicalUnchangedOnConflict == integrationResult = "conflict"
  => canonicalTree = conflictSnapshot
\* Rule 1: a rename recorded while the device's own commit P uploads (into an
\* existing or a new folder, and also when a successor rename collapses that
\* pair while the apply of P starts), during the apply of P, or during the upload of
\* its stale cohort, with no other writer and no OBTS write of other bytes,
\* never conflicts. A crash before the advanced base is durable restores K for
\* the upload-time rename; the model does not re-run the pre-apply upgrade after
\* restart, which the next apply of P does, so that path is checked crash-free.
SingleWriterRenameNeverConflicts ==
  (renamedDuringApply \/ renamedDuringStaleUpload \/ (renamedBeforeAcceptance /\ ~crashed))
  /\ ~remoteAdvanced /\ touchedHorizon = {} /\ ~rebasedAfterCapture
  => integrationResult # "conflict"
\* Rule 2: rolled-back bytes (an OBTS rollback or a stale save after P's
\* capture) never replace P's text through a clean merge.
NoSilentOwnTextLoss == integrationResult = "merged"
  => canonicalTree["destination"] # "rolled-back"
\* The device never writes a frozen intent that its own reader rejects: sync
\* never stops on stale_provenance_corrupt.
SyncNeverStopsOnOwnIntent == phase # "stopped"
\* A captured proposal and its frozen pair carry one base, never newer than
\* the pending pair's base.
CapturedBaseNotNewerThanPair == keptCapture.base # NoBase =>
  keptCapture.pairBase = keptCapture.base /\ NoNewer(keptCapture.base, pairBase)
AllSafety == NoUnauthorizedBaseAdvance /\ BasePinPrecedesDurableIntent
  /\ FrozenAttemptNeverRebound /\ RestartRestoresDurableBase
  /\ UnrelatedEvidenceBaseRetained /\ NoFalseOwnOnlyConflict
  /\ RemoteUnrelatedSurvivesMerge /\ CanonicalUnchangedOnConflict
  /\ SingleWriterRenameNeverConflicts /\ NoSilentOwnTextLoss
  /\ SyncNeverStopsOnOwnIntent /\ CapturedBaseNotNewerThanPair

WitnessNotReached ==
  CASE Mutation = "reach-rebase-merge" -> integrationResult # "merged"
    [] Mutation = "reach-accepted-after-rename" ->
      ~(phase = "integrated" /\ acceptedAtEvent = FALSE)
    [] Mutation = "reach-crash-restart" -> ~(restarted /\ pairBase = P)
    [] Mutation = "reach-own-only-merge" -> integrationResult # "merged"
    [] Mutation = "reach-remote-disjoint-merge" ->
      ~(integrationResult = "merged" /\ remoteKind = "disjoint")
    [] Mutation = "reach-remote-overlap-conflict" ->
      ~(integrationResult = "conflict" /\ remoteKind = "overlap")
    [] Mutation = "reach-stale-merged-rebase" ->
      ~(integrationResult = "merged" /\ acceptKind = "stale-merged" /\ pairBase = P)
    [] Mutation = "reach-unrelated-evidence-retained" ->
      ~(integrationResult = "merged" /\ unrelatedEvidence["unrelated"] = K)
    [] Mutation = "case-live-identity" ->
      ~(phase = "guard-invalid" /\ ~liveQueueIdentity /\ pairBase = K)
    [] Mutation = "mutant-omit-live-identity" ->
      ~(phase = "rebased" /\ ~liveQueueIdentity /\ pairBase = P)
    [] Mutation = "case-local-head" ->
      ~(phase = "guard-invalid" /\ ~localHeadP /\ pairBase = K)
    [] Mutation = "case-not-ancestor" ->
      ~(phase = "guard-invalid" /\ ~pAncestor /\ pairBase = K)
    [] Mutation = "case-already-canonical" ->
      ~(phase = "guard-invalid" /\ ~pNotCanonical /\ pairBase = K)
    [] Mutation = "case-target-endpoint-differs" ->
      ~(phase = "guard-invalid" /\ ~targetEndpointsMatchP /\ pairBase = K)
    [] Mutation = "mutant-omit-endpoint-equality" ->
      ~(phase = "rebased" /\ ~targetEndpointsMatchP /\ pairBase = P)
    [] Mutation = "case-intent-mismatch" ->
      ~(phase = "guard-invalid" /\ ~intentConsistent /\ pairBase = K)
    [] Mutation = "case-source-missing" ->
      ~(phase = "guard-invalid" /\ sourceRegular = "missing" /\ pairBase = K)
    [] Mutation = "case-source-nonfile" ->
      ~(phase = "guard-invalid" /\ sourceRegular = "nonregular" /\ pairBase = K)
    [] Mutation = "case-destination-occupied" ->
      ~(phase = "guard-invalid" /\ ~destinationFree /\ pairBase = K)
    [] Mutation = "case-hierarchy-invalid" ->
      ~(phase = "guard-invalid" /\ ~hierarchyClear /\ pairBase = K)
    [] Mutation \in Blockers ->
      ~(phase = "evidence-blocked" /\ endpointBlockers = {Mutation} /\ pairBase = K)
    [] Mutation = "case-touched-horizon" ->
      ~(phase = "horizon-blocked" /\ touchedHorizon # {} /\ pairBase = K)
    [] Mutation = "case-frozen-capture" -> ~(frozen /\ pairBase = K)
    [] Mutation = "reach-rename-during-apply-merge" ->
      ~(renamedDuringApply /\ ~remoteAdvanced /\ pairBase = P /\ integrationResult = "merged")
    [] Mutation = "reach-rename-during-apply-remote-disjoint-merge" ->
      ~(renamedDuringApply /\ remoteKind = "disjoint" /\ integrationResult = "merged")
    [] Mutation = "reach-rename-during-apply-remote-overlap-conflict" ->
      ~(renamedDuringApply /\ remoteKind = "overlap" /\ integrationResult = "conflict")
    [] Mutation = "reach-rename-during-apply-rollback-conflict" ->
      ~(renamedDuringApply /\ touchedHorizon # {} /\ pairBase = K /\ integrationResult = "conflict")
    [] Mutation = "reach-stale-upload-rename-merge" ->
      ~(renamedDuringStaleUpload /\ ~remoteAdvanced /\ pairBase = P /\ integrationResult = "merged")
    [] Mutation = "reach-stale-upload-rename-remote-disjoint-merge" ->
      ~(renamedDuringStaleUpload /\ remoteKind = "disjoint" /\ integrationResult = "merged")
    [] Mutation = "reach-stale-upload-rename-remote-source-conflict" ->
      ~(renamedDuringStaleUpload /\ acceptKind = "remote-source" /\ pairBase = R
        /\ integrationResult = "conflict")
    [] Mutation = "reach-stale-upload-rename-rebased-conflict" ->
      ~(renamedDuringStaleUpload /\ rebasedAfterCapture /\ pairBase = R
        /\ integrationResult = "conflict")
    [] Mutation = "reach-new-folder-rename-merge" ->
      ~(renamedBeforeAcceptance /\ destinationParent = "new" /\ ~remoteAdvanced
        /\ pairBase = P /\ integrationResult = "merged")
    [] Mutation = "reach-new-folder-rename-remote-overlap-conflict" ->
      ~(renamedBeforeAcceptance /\ destinationParent = "new" /\ remoteKind = "overlap"
        /\ integrationResult = "conflict")
    [] Mutation = "reach-collapsed-rename-merge" ->
      ~(successorCollapsed /\ ~remoteAdvanced /\ pairBase = P /\ integrationResult = "merged")
    [] Mutation = "reach-collapsed-rename-remote-source-conflict" ->
      ~(successorCollapsed /\ acceptKind = "remote-source" /\ pairBase = K
        /\ integrationResult = "conflict")
    [] Mutation = "reach-kept-pair-capture-conflict" ->
      ~(acceptKind = "remote-source" /\ keptCapture.obligation = P /\ keptCapture.base = K
        /\ keptCapture.pairBase = K /\ integrationResult = "conflict"
        /\ canonicalTree = conflictSnapshot)
    [] Mutation = "reach-collapsed-rename-stale-save-conflict" ->
      ~(successorCollapsed /\ touchedHorizon # {} /\ pairBase = K
        /\ integrationResult = "conflict")
    [] OTHER -> TRUE
Spec == Init /\ [][Next]_vars
=============================================================================
