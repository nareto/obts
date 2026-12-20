---- MODULE OBTSRenameAuthoring ----
EXTENDS Naturals, FiniteSets, TLC

\* OBTS-FM-014 companion, architecture revisions 52, 62 and 91. Symbolic guards, evidence, and three-path trees.
\* Revision 62: the accepted proposal may be ordinary or stale, and target C may be P itself
\* ("verbatim") or a merge/resolution that carries P's endpoints ("stale-merged"); the guard is
\* endpoint equality between P and C, not C = P with a null recorded base.
\* Revision 91: a rename recorded while local_head is an accepted, not yet applied own commit P
\* (the apply of P is running and its pre-apply upgrade already ran without the pair) takes P
\* as its base at record time, lowered only by endpoint evidence that an OBTS write left. With
\* one writer that rename never conflicts; an OBTS write that rolled the source back keeps the
\* older base so the server never merges the rolled-back bytes over P.
CONSTANT Mutation
Paths == {"source", "destination", "unrelated"}
Blockers == {"obligation-source", "obligation-destination", "horizon-source",
  "horizon-destination", "held-source", "held-destination", "stale-source",
  "stale-destination", "blocked-successor", "confirmed-successor"}
K == "K"
P == "P"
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
  integrationResult, acceptedAtEvent, renamedDuringApply
vars == <<phase, liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
  targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
  pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
  endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
  canonicalTree, proposalTree, conflictSnapshot, remoteAdvanced, remoteKind,
  integrationResult, acceptedAtEvent, renamedDuringApply>>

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
    proposalTree, remoteAdvanced, remoteKind, integrationResult, renamedDuringApply>>

RecordRenameBeforeAcceptance ==
  /\ phase = "pending" /\ sourceRegular' = "regular"
  /\ destinationFree' = TRUE /\ hierarchyClear' = TRUE
  /\ phase' = "rename-recorded"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, endpointBlockers, touchedHorizon, unrelatedEvidence,
    crashed, restarted, canonicalTree, proposalTree, conflictSnapshot,
    remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent, renamedDuringApply>>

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
    proposalTree, integrationResult, renamedDuringApply>>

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
    renamedDuringApply>>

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
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent>>

AcceptAfterRename ==
  /\ phase = "rename-recorded"
  /\ liveQueueIdentity' = TRUE /\ localHeadP' = TRUE /\ pAncestor' = TRUE
  /\ pNotCanonical' = TRUE /\ targetEndpointsMatchP' = TRUE
  /\ acceptKind' \in {"verbatim", "stale-merged"}
  /\ intentConsistent' = TRUE /\ canonicalTree' = AcceptedTree(acceptKind')
  /\ conflictSnapshot' = AcceptedTree(acceptKind') /\ acceptedAtEvent' = FALSE
  /\ phase' = "accepted-after-rename"
  /\ UNCHANGED <<sourceRegular, destinationFree, hierarchyClear, pairBase,
    frozen, frozenBase, pinnedBases, durableBase, endpointBlockers,
    touchedHorizon, unrelatedEvidence, crashed, restarted, proposalTree,
    remoteAdvanced, remoteKind, integrationResult, renamedDuringApply>>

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
    integrationResult, acceptedAtEvent, renamedDuringApply>>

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
    acceptedAtEvent, renamedDuringApply>>

AddTouchedHorizon ==
  /\ phase = "accepted" /\ Mutation = "case-touched-horizon"
  /\ touchedHorizon' = {"source", "destination"}
  /\ phase' = "horizon-blocked"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply>>

AuthoringGuard == liveQueueIdentity /\ localHeadP /\ pAncestor /\ pNotCanonical
  /\ targetEndpointsMatchP /\ intentConsistent
EndpointTreeValid == sourceRegular = "regular" /\ destinationFree /\ hierarchyClear
NoEndpointEvidence == endpointBlockers = {} /\ touchedHorizon = {}
MayRebase == AuthoringGuard /\ EndpointTreeValid /\ NoEndpointEvidence
  /\ pairBase = K /\ ~frozen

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
    acceptedAtEvent, renamedDuringApply>>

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
    conflictSnapshot, remoteAdvanced, remoteKind, integrationResult, acceptedAtEvent, renamedDuringApply>>

FreezePair ==
  /\ phase \in {"accepted", "accepted-after-rename"}
  /\ ~frozen /\ frozen' = TRUE /\ frozenBase' = pairBase /\ phase' = "frozen"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, pinnedBases,
    durableBase, sourceRegular, destinationFree, hierarchyClear, endpointBlockers,
    touchedHorizon, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply>>

RebindFrozenMutant ==
  /\ Mutation = "mutant-rebind-frozen" /\ phase = "frozen"
  /\ pinnedBases' = pinnedBases \cup {P}
  /\ pairBase' = P /\ durableBase' = P /\ phase' = "rebased"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase,
    sourceRegular, destinationFree, hierarchyClear, endpointBlockers,
    touchedHorizon, unrelatedEvidence, crashed, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply>>

Crash ==
  /\ phase \in {"base-pinned", "rebased", "frozen"} /\ ~crashed
  /\ crashed' = TRUE /\ phase' = "crashed"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, restarted, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply>>

Restart ==
  /\ crashed /\ ~restarted
  /\ restarted' = TRUE /\ pairBase' = durableBase /\ phase' = "restarted"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, canonicalTree,
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, integrationResult,
    acceptedAtEvent, renamedDuringApply>>

BaseForProposal == IF pairBase = P THEN PTree ELSE KTree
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
    proposalTree, integrationResult, acceptedAtEvent, renamedDuringApply>>

RemoteAdvanceOverlap ==
  /\ phase \in {"rebased", "restarted"} /\ ~remoteAdvanced
  /\ canonicalTree' = RemoteOverlapTree /\ conflictSnapshot' = RemoteOverlapTree
  /\ remoteAdvanced' = TRUE /\ remoteKind' = "overlap" /\ phase' = "remote-advanced"
  /\ UNCHANGED <<liveQueueIdentity, localHeadP, pAncestor, pNotCanonical,
    targetEndpointsMatchP, acceptKind, intentConsistent, pairBase, frozen, frozenBase,
    pinnedBases, durableBase, sourceRegular, destinationFree, hierarchyClear,
    endpointBlockers, touchedHorizon, unrelatedEvidence, crashed, restarted,
    proposalTree, integrationResult, acceptedAtEvent, renamedDuringApply>>

IntegrateProposal ==
  /\ phase \in {"rebased", "restarted", "remote-advanced", "recorded-at-k"}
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
    proposalTree, conflictSnapshot, remoteAdvanced, remoteKind, acceptedAtEvent, renamedDuringApply>>

Next == AcceptProposal \/ RecordRenameBeforeAcceptance \/ AcceptAfterRename
  \/ InvalidateSelectedGuard \/ AddEndpointEvidence \/ AddTouchedHorizon
  \/ PinNewBase \/ PersistNewBase \/ FreezePair
  \/ RebindFrozenMutant \/ Crash \/ Restart \/ RemoteAdvanceDisjoint
  \/ RemoteAdvanceOverlap \/ IntegrateProposal \/ AcceptBeforeRename
  \/ ObtsRollsBackSource \/ RecordRenameDuringApply \/ UNCHANGED vars

OwnHeadAccepted == liveQueueIdentity /\ localHeadP /\ pAncestor /\ pNotCanonical
  /\ intentConsistent
NoUnauthorizedBaseAdvance == pairBase = P =>
  (IF renamedDuringApply THEN OwnHeadAccepted ELSE AuthoringGuard)
  /\ EndpointTreeValid /\ NoEndpointEvidence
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
\* Rule 1: a rename recorded during the apply of the device's own accepted
\* commit, with no other writer and no OBTS write of other bytes, never conflicts.
SingleWriterRenameNeverConflicts == renamedDuringApply /\ ~remoteAdvanced
  /\ touchedHorizon = {} => integrationResult # "conflict"
\* Rule 2: rolled-back bytes never replace P's text through a clean merge.
NoSilentOwnTextLoss == integrationResult = "merged"
  => canonicalTree["destination"] # "rolled-back"
AllSafety == NoUnauthorizedBaseAdvance /\ BasePinPrecedesDurableIntent
  /\ FrozenAttemptNeverRebound /\ RestartRestoresDurableBase
  /\ UnrelatedEvidenceBaseRetained /\ NoFalseOwnOnlyConflict
  /\ RemoteUnrelatedSurvivesMerge /\ CanonicalUnchangedOnConflict
  /\ SingleWriterRenameNeverConflicts /\ NoSilentOwnTextLoss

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
    [] OTHER -> TRUE
Spec == Init /\ [][Next]_vars
=============================================================================
