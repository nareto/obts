---- MODULE OBTSStaleProposal ----
EXTENDS Naturals, FiniteSets, TLC

(***************************************************************************
FM001/FM002 focused provenance companion, architecture revisions 36, 62, 92, 93, 99 and 101.
Refines OBTS-SAF-002, OBTS-SAF-005, OBTS-SYNC-STALE-001,
OBTS-SYNC-BASE-001, OBTS-SYNC-IMM-001, OBTS-PER-STALE-001. Four paths:
p touched/stale, q inherited/known fresh revert, u untouched/fresh,
b a mixed-cohort identity (binary or absence). M0[q]={}, C[q]=RemoteQ; M0[u]=C[u]={}.
M0 -> C -> D ancestry is symbolic; K is the captured applied parent even
when canonical main advances. Recapture uses the newly applied parent/tree.
Token sets abstract exact per-path bytes/deltas, not Markdown algorithms.
Scenario chooses disjoint/overlap/binary/delete/identity, mixed binary/delete
identity with clean text, or a later apply. One crash, two local generations,
one q canonical advance and at most one later apply with ordered M0 < M1. Journal intent,
queue/base, horizon and obligations are durable; running is volatile. Clock
expiry abstracts >=3s, queue drain is a separate event. Publication is assumed.
Four isolated bounded publication projections additionally cover acknowledged P,
retirement handover, drained no-op settlement and held-P rebuild continuation. For the held fresh q revert,
a wrong proposal-base attribution makes local equal base and selects remote;
P attribution detects overlapping changes instead.
No fair delivery/liveness or actual implementation conformance is claimed.
***************************************************************************)
CONSTANTS Scenario, WrongBase, ClearAtCleanup, NullRetry, MixFresh,
          OlderBaseDiff, AllOrNothingIdentity, RebindRetry, ReplaceOldBase
ASSUME Scenario \in {"disjoint", "overlap", "binary", "delete", "identical",
                   "mixed-binary", "mixed-delete", "later-apply", "handover", "ack", "noop", "held", "held-repair", "footprint", "cohort-folder"}
ASSUME WrongBase \in BOOLEAN /\ ClearAtCleanup \in BOOLEAN
ASSUME NullRetry \in BOOLEAN /\ MixFresh \in BOOLEAN
ASSUME OlderBaseDiff \in BOOLEAN /\ AllOrNothingIdentity \in BOOLEAN
ASSUME RebindRetry \in BOOLEAN /\ ReplaceOldBase \in BOOLEAN

M0 == "M0"
C == "C"
M1 == "M1"
Paths == {"p", "q", "u", "b"}
Value(kind, bytes) == [kind |-> kind, bytes |-> bytes]
Mixed == Scenario \in {"mixed-binary", "mixed-delete"}
BKind == IF Scenario = "mixed-delete" THEN "absent" ELSE "binary"
BInitial == IF Scenario = "mixed-delete" THEN {} ELSE {"identical-b"}
BNatural == IF Scenario = "mixed-delete" THEN {"old-b"} ELSE {}
None == "none"
Remote == {"remote"}
RemoteQ == {"remote-q"}
Local(g) == IF Scenario = "delete" THEN {} ELSE
            IF Scenario = "identical" THEN Remote ELSE
            IF g = 1 THEN {"local-1"} ELSE {"local-1", "local-2"}
Stages == {"plan", "ready", "commit", "queue", "clean", "admitted",
           "ref", "result", "applied", "ordinary", "pins", "rebuilt", "corrupt", "done"}
VARIABLE r
vars == <<r>>
Init == r = [stage |-> IF Scenario = "handover" THEN "result" ELSE IF Scenario = "noop" THEN "ready" ELSE "plan", running |-> TRUE, crashes |-> 0,
  mutated |-> FALSE, journal |-> TRUE, journalBase |-> M0,
  \* The no-op projection starts after the settlement claim's initial drain.
  touched |-> IF Mixed THEN {"p", "q", "b"} ELSE {"p", "q"}, horizon |-> FALSE, expired |-> FALSE, drained |-> Scenario = "noop",
  obligation |-> IF Scenario \in {"handover", "noop"} THEN M0 ELSE None, pinned |-> TRUE, generation |-> IF Scenario \in {"handover", "noop"} THEN 1 ELSE 0, settled |-> 0,
  local |-> IF Scenario = "noop" THEN Remote ELSE {}, mainP |-> Remote, mainQ |-> RemoteQ, advanced |-> FALSE,
  captured |-> 0, proposalP |-> {}, proposalQ |-> RemoteQ,
  parent |-> None, appliedParent |-> C, naturalQ |-> RemoteQ, intentBase |-> None, queueBase |-> None, boundBase |-> None,
  outcome |-> "none", integrationBase |-> None, retry |-> FALSE,
  saveKind |-> None, secondSticky |-> FALSE, crashSeam |-> None,
  restartedSeam |-> None, freshHeld |-> FALSE, freshKnown |-> FALSE, pendingConflict |-> FALSE,
  untouched |-> {}, mainU |-> {}, proposalU |-> {}, rejectedRetry |-> FALSE,
  naturalP |-> Remote, naturalU |-> {}, mainB |-> BInitial,
  naturalB |-> IF Mixed THEN Value("binary", BNatural) ELSE Value(BKind, BInitial),
  admittedBase |-> None, offeredBase |-> None, retryOffers |-> 0, differentOffered |-> FALSE,
  deviceRef |-> 0, lastRetryOutcome |-> "none", rejectedState |-> <<>>,
  postRestartRetry |-> FALSE, postRestartIntegrated |-> FALSE, restartCommit |-> 0,
  authored |-> {}, identities |-> {}, divergent |-> {}, integrationBefore |-> [x \in Paths |-> Value("absent", {})],
  laterApplied |-> FALSE, laterProposal |-> FALSE, newerBaseP |-> {}, ackKind |-> None, ackBase |-> None, retirementBase |-> None, heldKind |-> None, heldBase |-> None, heldFallback |-> M0, heldIdentity |-> "P", heldOlder |-> FALSE, heldResult |-> None, heldAssociation |-> TRUE, heldPin |-> None, heldRepaired |-> FALSE, heldRecordedMain |-> M0,
  fpKind |-> None, fpLive |-> FALSE, cfKind |-> None, cfSettled |-> {}]

Run == r.running /\ Scenario \notin {"handover", "ack", "noop", "held", "held-repair", "footprint", "cohort-folder"}
Save(kind) ==
  /\ Run /\ r.generation = 0
  /\ (r.journal \/ r.horizon) /\ "p" \in r.touched
  /\ r' = [r EXCEPT !.generation = 1, !.local = Local(1),
           !.obligation = r.journalBase, !.saveKind = kind]
PreMutationSave == /\ ~r.mutated /\ Save("pre")
GateQueuedSave == /\ r.mutated /\ r.horizon /\ Save("queued")
PostApplyFlush == /\ r.mutated /\ r.horizon /\ Save("flush")
ApplyMutation ==
  /\ Run /\ r.stage = "plan"
  \* A pre-mutation save is deferred; either route still completes C ancestry.
  /\ r' = [r EXCEPT !.mutated = TRUE, !.horizon = TRUE, !.stage = "ready"]
HorizonElapsed ==
  /\ (Run \/ Scenario = "noop") /\ r.horizon /\ ~r.expired
  /\ r' = [r EXCEPT !.expired = TRUE]
DrainAdapterQueue ==
  /\ (Run \/ Scenario = "noop") /\ r.horizon /\ r.expired /\ ~r.drained
  /\ r' = [r EXCEPT !.drained = TRUE]
EndHorizon ==
  /\ (Run \/ Scenario = "noop") /\ r.horizon /\ r.expired /\ r.drained
  /\ r' = [r EXCEPT !.horizon = FALSE,
    !.stage = IF Scenario = "noop" /\ r.stage = "applied" THEN "done" ELSE @,
    !.pinned = IF Scenario = "noop" /\ r.obligation = None THEN FALSE ELSE @]
KnownFreshRevert ==
  \* Actor authors from observed C; expiry alone is NOT evidence of reload.
  /\ Run /\ r.mutated /\ ~r.horizon /\ ~r.freshKnown
  /\ r.stage = "ready" /\ r.captured = 0
  /\ r' = [r EXCEPT !.freshKnown = TRUE, !.freshHeld = TRUE]
UntouchedFreshEdit ==
  \* A later post-settlement edit remains visible for a subsequent ordinary scan.
  /\ Run /\ r.untouched = {} /\ r.stage = "ready" /\ r.captured = 0
  /\ r' = [r EXCEPT !.untouched = {"user-u"}]
StickySecondEdit ==
  /\ Run /\ r.generation = 1 /\ r.settled < 1
  /\ r.stage = "queue"
  /\ r' = [r EXCEPT !.generation = 2, !.local = Local(2),
           !.secondSticky = TRUE]
CreateCohortCommit ==
  /\ Run /\ r.stage = "ready" /\ r.generation > r.settled
  /\ r' = [r EXCEPT !.stage = "commit", !.captured = r.generation,
    !.proposalP = r.local, !.proposalQ = IF MixFresh /\ r.freshHeld THEN {} ELSE r.mainQ,
    !.naturalQ = r.mainQ, !.naturalP = r.mainP, !.naturalU = r.mainU,
    !.naturalB = IF Mixed /\ r.captured = 0 THEN Value("binary", BNatural) ELSE Value(BKind, r.mainB),
    !.parent = r.appliedParent, !.intentBase = IF WrongBase THEN C ELSE r.obligation,
    !.queueBase = None, !.boundBase = None, !.admittedBase = None, !.outcome = "none",
    !.offeredBase = None, !.retryOffers = 0, !.differentOffered = FALSE, !.retry = FALSE,
    !.lastRetryOutcome = "none", !.postRestartRetry = FALSE,
    !.postRestartIntegrated = FALSE, !.laterProposal = r.laterApplied]
PublishQueue ==
  /\ Run /\ r.stage = "commit"
  /\ r' = [r EXCEPT !.stage = "queue", !.queueBase = r.intentBase]
CleanupJournal ==
  /\ Run /\ r.stage = "queue"
  \* Horizon, obligation and intent already have durable queue/state ownership.
  /\ r' = [r EXCEPT !.stage = "clean", !.journal = FALSE,
    !.obligation = IF ClearAtCleanup THEN None ELSE @]
AdmitProposal ==
  /\ Run /\ r.stage = "clean"
  /\ r' = [r EXCEPT !.stage = "admitted", !.boundBase = r.queueBase, !.admittedBase = r.queueBase]
AdvanceCanonical ==
  /\ Run /\ r.stage = "admitted" /\ ~r.advanced
  /\ r' = [r EXCEPT !.advanced = TRUE, !.mainQ = RemoteQ \cup {"new-remote-q"}]
MoveDeviceRef ==
  /\ Run /\ r.stage = "admitted"
  /\ r' = [r EXCEPT !.stage = "ref", !.deviceRef = r.captured]
\* K and D are independently frozen at commit creation. Kind is part of identity.
\* In mixed scenarios M0[b] precedes K[b], while canonical main has independently
\* reached the same b value as the stale cohort. q remains inherited from K.
NaturalTree == [x \in Paths |-> CASE x = "p" -> Value(IF Scenario = "binary" THEN "binary" ELSE "text", r.naturalP)
  [] x = "q" -> Value("binary", r.naturalQ)
  [] x = "u" -> Value("text", r.naturalU)
  [] OTHER -> r.naturalB]
ProposalTree == [x \in Paths |-> CASE x = "p" ->
    Value(IF Scenario = "delete" THEN "absent" ELSE IF Scenario = "binary" THEN "binary" ELSE "text", r.proposalP)
  [] x = "q" -> Value("binary", r.proposalQ)
  [] x = "u" -> Value("text", r.proposalU)
  [] OTHER -> Value(BKind, BInitial)]
MainTree == [x \in Paths |-> CASE x = "p" ->
    Value(IF Scenario = "binary" THEN "binary" ELSE "text", r.mainP)
  [] x = "q" -> Value("binary", r.mainQ)
  [] x = "u" -> Value("text", r.mainU)
  [] OTHER -> Value(BKind, r.mainB)]
BaseTree(base) == IF base \in {C, None} THEN NaturalTree ELSE
  [x \in Paths |-> CASE x = "p" ->
      Value(IF Scenario = "binary" THEN "binary" ELSE "text", IF base = M1 THEN r.newerBaseP ELSE {})
    [] x = "q" -> Value("binary", {})
    [] x = "u" -> Value("text", {})
    [] OTHER -> IF Mixed THEN Value("binary", {"base-b"}) ELSE Value(BKind, BInitial)]
Changed(left, right) == {x \in Paths : left[x] # right[x]}
ActualAuthored == Changed(NaturalTree, ProposalTree)
Authored == IF OlderBaseDiff THEN Changed(BaseTree(r.boundBase), ProposalTree) ELSE ActualAuthored
Identities == {x \in Authored : MainTree[x] = ProposalTree[x]}
Divergent == IF AllOrNothingIdentity /\ Identities # Authored THEN Authored ELSE Authored \ Identities
CanMergePath(x) ==
  \/ MainTree[x] = BaseTree(r.boundBase)[x]
  \/ ProposalTree[x] = BaseTree(r.boundBase)[x]
  \/ (MainTree[x].kind = "text" /\ ProposalTree[x].kind = "text"
       /\ (x # "p" \/ Scenario \in {"disjoint", "mixed-binary", "mixed-delete", "later-apply"}))
MergePath(x) == IF ProposalTree[x] = BaseTree(r.boundBase)[x] THEN MainTree[x]
  ELSE IF MainTree[x] = BaseTree(r.boundBase)[x] THEN ProposalTree[x]
  ELSE Value("text", MainTree[x].bytes \cup ProposalTree[x].bytes)
RetryState == <<r.admittedBase, r.boundBase, r.deviceRef, r.mainP, r.mainQ, r.mainU, r.mainB>>
OfferRetryBase(base) ==
  /\ Run /\ r.stage = "ref" /\ r.offeredBase = None /\ ~r.retry
  /\ r' = [r EXCEPT !.offeredBase = base, !.retryOffers = @ + 1,
    !.differentOffered = IF base # r.admittedBase THEN TRUE ELSE @]
OfferSameRetryBase == OfferRetryBase(r.admittedBase)
OfferDifferentRetryBase == /\ ~r.differentOffered /\ OfferRetryBase(C)
RetryExistingDeviceCommit ==
  /\ Run /\ r.stage = "ref" /\ r.offeredBase # None
  /\ r.offeredBase = r.admittedBase /\ ~r.retry
  /\ r' = [r EXCEPT !.retry = TRUE, !.offeredBase = None,
    !.boundBase = IF NullRetry THEN None ELSE r.admittedBase,
    !.lastRetryOutcome = "accepted",
    !.postRestartRetry = r.restartedSeam = "ref" /\ r.restartCommit = r.captured]
RejectDifferentRetryBase ==
  /\ Run /\ r.stage = "ref" /\ r.offeredBase # None
  /\ r.offeredBase # r.admittedBase /\ ~RebindRetry
  /\ r' = [r EXCEPT !.rejectedRetry = TRUE, !.offeredBase = None,
    !.lastRetryOutcome = "rejected", !.rejectedState = RetryState]
RebindDifferentRetryBase ==
  /\ Run /\ r.stage = "ref" /\ r.offeredBase # None
  /\ r.offeredBase # r.admittedBase /\ RebindRetry
  /\ r' = [r EXCEPT !.rejectedRetry = TRUE, !.admittedBase = r.offeredBase,
    !.boundBase = r.offeredBase, !.offeredBase = None, !.lastRetryOutcome = "accepted"]
IntegrateThreeWay ==
  /\ Run /\ r.stage = "ref" /\ r.offeredBase = None
  /\ r.lastRetryOutcome # "rejected"
  /\ LET conflict == \E x \in Divergent : ~CanMergePath(x)
         result == [x \in Paths |-> IF conflict \/ x \notin Divergent THEN MainTree[x] ELSE MergePath(x)]
     IN r' = [r EXCEPT !.stage = "result", !.integrationBase = r.boundBase,
       !.outcome = IF conflict THEN "conflict" ELSE "merged",
       !.integrationBefore = MainTree, !.authored = Authored,
       !.identities = Identities, !.divergent = Divergent,
       !.mainP = result["p"].bytes, !.mainQ = result["q"].bytes,
       !.mainU = result["u"].bytes, !.mainB = result["b"].bytes,
       !.postRestartIntegrated = r.postRestartRetry /\ r.boundBase = M0]
ApplySettledContent ==
  /\ Run /\ r.stage = "result" /\ r.outcome = "merged"
  /\ r' = [r EXCEPT !.stage = "applied", !.settled = r.captured, !.appliedParent = "settled-C",
    !.obligation = IF r.captured = r.generation THEN None ELSE @,
    !.local = IF r.captured = r.generation THEN r.mainP ELSE @]
HandoverPendingConflict ==
  /\ Run /\ r.stage = "result" /\ r.outcome = "conflict"
  /\ r' = [r EXCEPT !.stage = "done", !.pendingConflict = TRUE,
           !.obligation = None]
LaterApplyDefersSticky ==
  /\ Run /\ Scenario = "later-apply" /\ r.stage = "applied"
  /\ r.generation > r.settled /\ ~r.laterApplied
  \* M1 is the already-settled canonical parent, newer than M0. A second apply
  \* advances canonical again but defers p's generation-2 local bytes.
  /\ r' = [r EXCEPT !.laterApplied = TRUE, !.journalBase = M1,
    !.newerBaseP = r.mainP, !.mainP = @ \cup {"later-remote"},
    !.appliedParent = "later-C", !.obligation = IF ReplaceOldBase THEN M1 ELSE @]
RecaptureLatestSticky ==
  /\ Run /\ r.stage = "applied" /\ r.generation > r.settled
  /\ r' = [r EXCEPT !.stage = "ready"]
SettleFreshSequentially ==
  /\ Run /\ r.stage = "applied" /\ r.generation = r.settled
  /\ r' = [r EXCEPT !.stage = "ordinary", !.mainQ = IF r.freshHeld THEN {} ELSE @,
    !.mainU = r.untouched, !.freshHeld = FALSE]
Finish ==
  /\ Run /\ r.stage = "ordinary"
  /\ r' = [r EXCEPT !.stage = "done"]
Crash ==
  /\ Run /\ r.crashes = 0
  /\ r.stage \in {"commit", "queue", "clean", "ref"}
  /\ r' = [r EXCEPT !.running = FALSE, !.crashes = 1, !.crashSeam = r.stage,
    !.retry = FALSE, !.offeredBase = None, !.lastRetryOutcome = "none",
    !.postRestartRetry = FALSE]
Restart ==
  /\ ~Run
  /\ r' = [r EXCEPT !.running = TRUE, !.restartedSeam = r.crashSeam, !.restartCommit = r.captured]
\* Bounded physical-publication projections: one retirement save or no-op.
RetirementPublication ==
  /\ r.running /\ Scenario = "handover" /\ r.stage = "result"
  /\ r' = [r EXCEPT !.stage = "applied", !.obligation = None,
    !.horizon = ~ClearAtCleanup, !.retirementBase = IF ClearAtCleanup THEN C ELSE M0]
LateRetirementSave ==
  /\ r.running /\ Scenario \in {"handover", "noop"} /\ r.stage = "applied"
  /\ Scenario = "handover" \/ r.horizon \/ ClearAtCleanup
  /\ r' = [r EXCEPT !.stage = "done", !.local = Local(1),
    !.obligation = r.retirementBase, !.saveKind = "retirement"]
NoopSettlement ==
  /\ r.running /\ Scenario = "noop" /\ r.stage = "ready"
  /\ ~r.horizon /\ r.drained /\ r.local = r.mainP
  /\ r' = [r EXCEPT !.stage = "applied", !.settled = r.generation,
    !.obligation = None, !.horizon = ~ClearAtCleanup, !.pinned = ~ClearAtCleanup,
    !.expired = FALSE, !.drained = FALSE,
    !.retirementBase = IF ClearAtCleanup THEN C ELSE M0]
AckQBase == IF WrongBase THEN {} ELSE RemoteQ
AckQTarget == RemoteQ \cup {"second-remote-q"}
AckQConflict == AckQTarget # AckQBase /\ {} # AckQBase /\ AckQTarget # {}
AckQResult == IF AckQConflict \/ {} = AckQBase THEN AckQTarget ELSE {}
\* Per-path cohort kinds: "stale" means C's bytes differ from P's on p (merge
\* or keep_server); "stale-match" means C carries P's p bytes and no older
\* independent evidence overlaps p; "stale-own-pair" is a match whose only
\* overlapping evidence is a pending rename pair at a base between P's recorded
\* base and P; "stale-older" carries P's bytes but an older horizon/obligation
\* overlaps p; "stale-rebased" carries P's bytes with no older evidence, but
\* something re-based p after P's capture (a live horizon from an apply or
\* rebuild write, after which an editor still showing older bytes may save, or
\* an obligation reclassified since the capture), so the device bytes may be a
\* late save derived from M0. Since revision 92 a matching path settles: its obligation is
\* removed ("settled") and later edits are ordinary work over C, whose p entry
\* is P's. In "ack", OlderBaseDiff keeps M0 on a matching path, ReplaceOldBase
\* advances a differing, older-evidence or rebased path to P, and ClearAtCleanup
\* settles every stale cohort path, including differing, older-evidence and
\* rebased ones.
AckMatchKinds == {"stale-match", "stale-own-pair"}
AckStaleKinds == {"stale", "stale-match", "stale-own-pair", "stale-older", "stale-rebased", "stale-remote-q"}
AckRetirementBase(kind) ==
  CASE kind \in AckMatchKinds -> IF OlderBaseDiff THEN M0 ELSE "settled"
    [] kind \in {"stale", "stale-older", "stale-rebased"} ->
         IF ClearAtCleanup THEN "settled" ELSE IF ReplaceOldBase THEN "P" ELSE M0
    [] kind = "stale-remote-q" -> M0
    [] OTHER -> None
AcknowledgeProposal ==
  /\ r.running /\ Scenario = "ack" /\ r.stage = "plan"
  /\ \E kind \in {"ordinary", "stale", "stale-match", "stale-own-pair", "stale-older", "stale-rebased", "stale-remote-q", "missing", "contained"} :
    r' = [r EXCEPT !.stage = "done", !.ackKind = kind,
      !.ackBase = IF kind \in {"missing", "contained"} THEN M0 ELSE "P",
      !.retirementBase = AckRetirementBase(kind),
      !.freshHeld = kind = "stale-remote-q",
      !.mainQ = IF kind = "stale-remote-q" THEN AckQResult ELSE @,
      !.proposalQ = IF kind = "stale-remote-q" THEN {} ELSE @,
      !.pendingConflict = kind = "stale-remote-q" /\ AckQConflict]
\* Revision 93 footprint projection. The apply of the device's own accepted
\* commit P authors from M0 = P. A note p lies in folder d. "own-echo": the
\* target's directory intent for d is the echo of the device's own accepted
\* folder change, which the pre-apply visible state already satisfies, and C
\* carries P's bytes on p, so the apply changes nothing on d or p. The user's
\* edit of p during the pull derives from P. "foreign-write": the apply writes
\* another device's bytes into p while an editor still shows P's bytes, and the
\* edit is that editor's late save. A path in S (touched) is captured as a stale
\* cohort at M0 = P; otherwise it is ordinary work on C. After that first
\* proposal is accepted the user edits p again; while the apply's horizon over
\* d or p is still live it blocks settlement and keeps the obligation at P
\* (fpLive). OlderBaseDiff models the pre-revision-93 rule that puts every
\* directory intent in S; ReplaceOldBase drops a written path from S.
\* Same-line values: P[p]="typed", C[p]="server" when another device changed p.
FpKinds == {"own-echo", "foreign-write"}
FpTouched == (r.fpKind = "foreign-write" /\ ~ReplaceOldBase) \/ (r.fpKind = "own-echo" /\ OlderBaseDiff)
FpOutcome(main, base, device) ==
  LET conflict == main # base /\ device # base /\ main # device
  IN [conflict |-> conflict,
      result |-> IF conflict THEN main ELSE IF main = base THEN device ELSE main]
FpFirst ==
  LET main == IF r.fpKind = "foreign-write" THEN "server" ELSE "typed"
      device == IF r.fpKind = "foreign-write" THEN "late" ELSE "continued"
  IN FpOutcome(main, IF FpTouched THEN "typed" ELSE main, device)
FpSecond ==
  FpOutcome(FpFirst.result, IF FpTouched /\ r.fpLive THEN "typed" ELSE FpFirst.result, "continued-2")
ApplyOwnAcceptedFootprint ==
  /\ r.running /\ Scenario = "footprint" /\ r.stage = "plan"
  /\ \E kind \in FpKinds, live \in BOOLEAN :
    r' = [r EXCEPT !.stage = "done", !.fpKind = kind, !.fpLive = live]
FootprintOwnEchoNoFalseConflict == Scenario = "footprint" /\ r.stage = "done" /\ r.fpKind = "own-echo" =>
  ~FpFirst.conflict /\ ~FpSecond.conflict /\ FpSecond.result = "continued-2"
\* The late save of a stale editor never replaces the other device's bytes
\* that the apply wrote: it is proposed at M0 and surfaces a conflict.
FootprintForeignWriteNotLost == Scenario = "footprint" /\ r.stage = "done" /\ r.fpKind = "foreign-write" =>
  FpFirst.conflict /\ FpFirst.result = "server"
NoOwnEchoFootprint == ~(Scenario = "footprint" /\ r.stage = "done" /\ r.fpKind = "own-echo" /\ r.fpLive)
\* Revision 99 cohort-folder projection. P, accepted at recorded base B, moved a
\* note from n inside folder d to m outside it; P's intent captured n, m and the
\* folder d, which the move left empty, all at B. The acknowledgement decides
\* which of P's cohort paths settle; then the user moves the note back to n
\* and edits it, and the device proposes n and the absence of m at C if no path
\* of the note kept its obligation, else at the kept base (sticky evidence).
\* Kinds: "own" single writer; "older-same" an obligation on n at a base O
\* older than B; "other-cohort" d's obligation is not P's unchanged capture;
\* "rebased" a live horizon touches d (and so n) after P's capture; in those
\* three the device's n may be a late save derived from older bytes. In
\* "foreign-note" another device changed the note at m after P, so C differs
\* from P on m. Values: O[n]="old", B[n]="typed", P[m]=C[m]="typed" or "server".
\* OlderBaseDiff is the pre-revision-99 rule: the cohort is P's changed files
\* only and every overlapping obligation of another path is older evidence.
\* ClearAtCleanup settles every carried path whatever the evidence; WrongBase
\* settles a path C does not carry.
\* Revision 101 adds the move-in-and-back shape ("in-out" kinds): before P's
\* capture the note at m was moved into d at n and straight back, and P
\* changed m's bytes. The undone move left an obligation at B on n, under d,
\* although n is absent at B, in P, in C and on disk. P's capture of the folder
\* d captures n with it. Then the user moves the note from m into d at n and
\* edits it. Values: B[m]="old", P[m]=C[m]="typed", n absent. In
\* "in-out-foreign" another device wrote a file at n after P, so C differs
\* from P under d. MixFresh is the pre-revision-101 capture: d's capture
\* leaves n's obligation out of P's cohort, where it is evidence against d.
CfPaths == {"n", "d", "m"}
CfInOutKinds == {"in-out", "in-out-foreign"}
CfKinds == {"own", "older-same", "other-cohort", "rebased", "foreign-note"} \cup CfInOutKinds
CfCohort(kind) == IF kind \in CfInOutKinds /\ MixFresh THEN {"d", "m"} ELSE CfPaths
CfOwnOverlap(x) == CASE x = "n" -> {"d"} [] x = "d" -> {"n"} [] OTHER -> {}
CfCarried(kind, x) == WrongBase \/
  (~(kind = "foreign-note" /\ x = "m") /\ ~(kind = "in-out-foreign" /\ x \in {"n", "d"}))
CfBlocked(kind, x) ==
  \/ kind = "older-same" /\ x = "n"
  \/ kind = "other-cohort" /\ x \in {"d", "n"}
  \/ kind = "rebased" /\ x \in {"d", "n"}
  \/ kind \in CfInOutKinds /\ MixFresh /\ x = "d"
CfEligible(kind) == {x \in CfCohort(kind) : CfCarried(kind, x) /\ (ClearAtCleanup \/ ~CfBlocked(kind, x))}
CfClosed(S) == \A x \in S : CfOwnOverlap(x) \subseteq S
\* The largest set of eligible paths whose own overlapping captures settle too.
CfSettle(kind) ==
  IF OlderBaseDiff THEN {x \in CfEligible(kind) \ {"d"} : CfOwnOverlap(x) = {}}
  ELSE IF ClearAtCleanup THEN CfEligible(kind)
  ELSE CHOOSE S \in SUBSET CfEligible(kind) : CfClosed(S) /\
    \A T \in SUBSET CfEligible(kind) : CfClosed(T) => T \subseteq S
AcknowledgeFolderCohort ==
  /\ r.running /\ Scenario = "cohort-folder" /\ r.stage = "plan"
  /\ \E kind \in CfKinds :
    r' = [r EXCEPT !.stage = "done", !.cfKind = kind, !.cfSettled = CfSettle(kind)]
CfLate == r.cfKind \in {"older-same", "other-cohort", "rebased"}
CfClaimed == IF CfPaths \subseteq r.cfSettled THEN "C" ELSE IF r.cfKind = "older-same" THEN "O" ELSE "B"
CfMain(x) == IF x = "n" THEN (IF r.cfKind = "in-out-foreign" THEN "server" ELSE "absent")
  ELSE IF r.cfKind = "foreign-note" THEN "server" ELSE "typed"
CfBase(x) == IF CfClaimed = "C" THEN CfMain(x)
  ELSE IF r.cfKind \in CfInOutKinds THEN (IF x = "m" THEN "old" ELSE "absent")
  ELSE IF x = "n" THEN (IF CfClaimed = "O" THEN "old" ELSE "typed")
  ELSE "absent"
CfDevice(x) == IF x = "m" THEN "absent" ELSE IF CfLate THEN "late" ELSE "continued"
CfPathConflict(x) == CfMain(x) # CfBase(x) /\ CfDevice(x) # CfBase(x) /\ CfMain(x) # CfDevice(x)
CfConflict == \E x \in {"n", "m"} : CfPathConflict(x)
CfResult(x) == IF CfConflict \/ CfDevice(x) = CfBase(x) THEN CfMain(x) ELSE CfDevice(x)
\* Moving the note back into the folder it left and editing it merges, and so
\* does moving it into a folder it once entered and left before P's capture.
CohortFolderOwnMoveBackNoConflict == Scenario = "cohort-folder" /\ r.stage = "done" /\ r.cfKind \in {"own", "in-out"} =>
  ~CfConflict /\ CfResult("n") = "continued" /\ CfResult("m") = "absent"
\* Older or independent evidence, or a re-base, keeps the base: a late save
\* surfaces a conflict and never silently drops P's moved bytes.
CohortFolderDoubtNotLost == Scenario = "cohort-folder" /\ r.stage = "done" /\ CfLate =>
  CfConflict /\ CfResult("m") = "typed"
\* Another device's change to the note, or inside the folder, after P is
\* merged or protected.
CohortFolderForeignNoteNotLost == Scenario = "cohort-folder" /\ r.stage = "done" /\ r.cfKind \in {"foreign-note", "in-out-foreign"} =>
  "server" \in {CfResult("n"), CfResult("m")}
NoOwnFolderCohortSettlement == ~(Scenario = "cohort-folder" /\ r.stage = "done" /\ r.cfKind = "own" /\ r.cfSettled = CfPaths)
NoInOutFolderCohortSettlement == ~(Scenario = "cohort-folder" /\ r.stage = "done" /\ r.cfKind = "in-out" /\ r.cfSettled = CfPaths)
\* Rebuild holds a later same-line edit on P's recorded footprint. Independent
\* older evidence cannot be upgraded. Durable identity/fallback survive a crash.
PrepareOriginalPins ==
  /\ r.running /\ Scenario = "held-repair" /\ r.stage = "plan"
  \* Snapshot before either held publication or F5 creates a fallback pin.
  /\ \E older \in BOOLEAN : r' = [r EXCEPT !.stage = "pins",
       !.heldOlder = older, !.heldPin = IF older THEN M0 ELSE None,
       !.heldBase = IF older THEN M0 ELSE None]
HoldPDerived ==
  /\ r.running /\ Scenario \in {"held", "held-repair"}
  /\ r.stage = IF Scenario = "held-repair" THEN "pins" ELSE "plan"
  /\ \E older \in (IF Scenario = "held-repair" THEN {r.heldOlder} ELSE BOOLEAN) :
    r' = [r EXCEPT !.stage = "ready", !.heldOlder = older,
       !.heldBase = IF older THEN M0 ELSE "P",
       \* A durably recorded M0 fallback is protected even when the base is P.
       !.heldPin = IF Scenario = "held-repair" \/ older THEN M0 ELSE None]
HeldCrash ==
  /\ r.running /\ Scenario \in {"held", "held-repair"} /\ r.stage \in {"ready", "applied"} /\ r.crashes = 0
  /\ r' = [r EXCEPT !.running = FALSE, !.crashes = 1, !.crashSeam = r.stage]
AdvanceHeldCanonical ==
  /\ r.running /\ Scenario = "held-repair" /\ r.stage = "ready" /\ ~r.heldRepaired
  \* Rebuild applies remote C while P is still held/queued (before P settles).
  /\ r' = [r EXCEPT !.stage = "rebuilt", !.heldRecordedMain = C]
\* First corruption precedes held publication; prior-held corruption follows
\* canonical advancement with the recorded M0 fallback pin still protected.
\* Path association is lost, so even another path's pin covers repair paths.
CorruptCompanion ==
  /\ r.running /\ Scenario = "held-repair" /\ ~r.heldRepaired
  /\ r.stage \in {"pins", "rebuilt"}
  /\ r' = [r EXCEPT !.stage = "corrupt", !.heldAssociation = FALSE]
RepairCompanion ==
  /\ r.running /\ Scenario = "held-repair" /\ r.stage = "corrupt" /\ ~r.heldAssociation
  /\ r' = [r EXCEPT !.stage = "ready", !.heldRepaired = TRUE,
       !.heldOlder = r.heldPin = M0,
       !.heldBase = IF r.heldPin = M0 /\ ~WrongBase THEN M0 ELSE r.heldIdentity,
       !.heldFallback = IF r.heldPin = M0 /\ ~WrongBase THEN M0 ELSE r.heldRecordedMain,
       \* Only after using the original snapshot may repair publish its own pin.
       !.heldPin = M0]
ReplaceHeldP ==
  /\ r.running /\ Scenario \in {"held", "held-repair"} /\ r.stage = "ready" /\ r.heldIdentity = "P"
  /\ r' = [r EXCEPT !.heldIdentity = "P-successor"]
SettleHeldP ==
  /\ r.running /\ Scenario \in {"held", "held-repair"} /\ r.stage = "ready"
  /\ \E kind \in {"acknowledged", "conflicted", "rejected"} :
    r' = [r EXCEPT !.stage = "applied", !.heldKind = kind,
      !.heldBase = IF r.heldOlder THEN M0 ELSE
        IF kind = "acknowledged" THEN IF WrongBase THEN M0 ELSE r.heldIdentity
        ELSE IF ReplaceOldBase THEN C ELSE r.heldFallback]
ProposeHeldP ==
  /\ r.running /\ Scenario \in {"held", "held-repair"} /\ r.stage = "applied"
  \* Same-line values: pre-P="old", P="typed", local="continued".
  \* With fallback, remote="remote"; selecting newer C makes a false fast-forward.
  /\ LET base == IF r.heldBase = C THEN "remote" ELSE
                   IF r.heldBase = M0 THEN "old" ELSE "typed"
         remote == IF r.heldKind = "acknowledged" THEN "typed" ELSE "remote"
         conflict == remote # base /\ "continued" # base
     IN r' = [r EXCEPT !.stage = "done", !.pendingConflict = conflict,
       !.heldResult = IF conflict THEN remote ELSE "continued"]
HeldOwnEditNoFalseConflict == Scenario \in {"held", "held-repair"} /\ r.stage = "done" /\
  r.heldKind = "acknowledged" /\ ~r.heldOlder =>
    ~r.pendingConflict /\ r.heldResult = "continued"
HeldOlderWins == Scenario \in {"held", "held-repair"} /\ r.heldOlder => r.heldBase = M0
HeldFallbackRecorded == Scenario \in {"held", "held-repair"} /\ r.stage \in {"applied", "done"} /\
  r.heldKind # "acknowledged" => r.heldBase = r.heldFallback
RetirementKeepsOldBase == Scenario \in {"handover", "noop"} /\ r.saveKind = "retirement" => r.obligation = M0
AcknowledgedAuthoringBase == Scenario = "ack" /\ r.stage = "done" =>
  /\ r.ackBase = IF r.ackKind \in {"missing", "contained"} THEN M0 ELSE "P"
  /\ (r.ackKind \in AckStaleKinds \ AckMatchKinds => r.retirementBase = M0)
  /\ (r.ackKind \in AckMatchKinds => r.retirementBase = "settled")
\* Continued same-line edit on cohort path p after the acknowledgement. Values:
\* M0[p]="old", P[p]="typed"; C[p]="server" when C differs from P. Under older
\* evidence or after a re-base the device bytes may be a late save derived from
\* M0, not from P.
\* A settled path has no explicit base: the server's natural base is C.
AckContinuation ==
  LET main == IF r.ackKind = "stale" THEN "server" ELSE "typed"
      base == CASE r.retirementBase = "P" -> "typed"
                [] r.retirementBase = "settled" -> main
                [] OTHER -> "old"
      device == IF r.ackKind \in {"stale-older", "stale-rebased"} THEN "late" ELSE "continued"
      conflict == main # base /\ device # base /\ main # device
  IN [conflict |-> conflict,
      result |-> IF conflict THEN main ELSE IF main = base THEN device ELSE main]
AckOwnContinuationNoFalseConflict == Scenario = "ack" /\ r.stage = "done" /\ r.ackKind \in AckMatchKinds =>
  ~AckContinuation.conflict /\ AckContinuation.result = "continued"
\* Another device's change that C merged into p is never replaced by a
\* continued edit that the server treats as authored on C.
AckServerChangeNotLost == Scenario = "ack" /\ r.stage = "done" /\ r.ackKind = "stale" =>
  AckContinuation.result = "server"
AckOlderEvidenceNotLost == Scenario = "ack" /\ r.stage = "done" /\ r.ackKind = "stale-older" =>
  AckContinuation.conflict /\ AckContinuation.result = "typed"
\* A path re-based after P's capture never lets a late save replace P's bytes
\* (and what C merged under them) without a conflict.
AckRebasedNotLost == Scenario = "ack" /\ r.stage = "done" /\ r.ackKind = "stale-rebased" =>
  AckContinuation.conflict /\ AckContinuation.result = "typed"
KnownFreshRevertNotLost == Scenario = "ack" /\ r.stage = "done" /\ r.freshHeld =>
  r.pendingConflict \/ r.mainQ = {}
NoopReleasesPin == Scenario = "noop" /\ r.obligation = None =>
  (r.horizon /\ r.pinned) \/ (r.stage = "done" /\ ~r.pinned /\ r.expired /\ r.drained /\ r.local = r.mainP)
NoRetirementSave == ~(Scenario = "handover" /\ r.stage = "done")
NoNoopSettlement == ~(Scenario = "noop" /\ r.stage = "applied")
NoAcknowledgedProposal == ~(Scenario = "ack" /\ r.stage = "done")
NoMatchingCohortSettlement == ~(Scenario = "ack" /\ r.stage = "done" /\ r.ackKind = "stale-match" /\ r.retirementBase = "settled")
NoOwnPairCohortSettlement == ~(Scenario = "ack" /\ r.stage = "done" /\ r.ackKind = "stale-own-pair" /\ r.retirementBase = "settled")
Next == PreMutationSave \/ GateQueuedSave \/ PostApplyFlush \/ ApplyMutation
  \/ HorizonElapsed \/ DrainAdapterQueue \/ EndHorizon \/ KnownFreshRevert
  \/ UntouchedFreshEdit \/ StickySecondEdit
  \/ CreateCohortCommit \/ PublishQueue \/ CleanupJournal \/ AdmitProposal
  \/ AdvanceCanonical \/ MoveDeviceRef \/ OfferSameRetryBase \/ OfferDifferentRetryBase
  \/ RetryExistingDeviceCommit \/ RebindDifferentRetryBase
  \/ RejectDifferentRetryBase \/ IntegrateThreeWay \/ ApplySettledContent \/ HandoverPendingConflict \/ LaterApplyDefersSticky \/ RecaptureLatestSticky
  \/ SettleFreshSequentially \/ Finish \/ Crash \/ Restart
  \/ RetirementPublication \/ LateRetirementSave \/ NoopSettlement \/ AcknowledgeProposal
  \/ ApplyOwnAcceptedFootprint \/ AcknowledgeFolderCohort
  \/ PrepareOriginalPins \/ AdvanceHeldCanonical \/ CorruptCompanion \/ RepairCompanion \/ HeldCrash \/ HoldPDerived \/ ReplaceHeldP \/ SettleHeldP \/ ProposeHeldP
  \/ (r.stage \in {"ready", "done"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ r.stage \in Stages /\ r.running \in BOOLEAN /\ r.crashes \in 0..1
  /\ r.generation \in 0..2 /\ r.settled \in 0..r.generation
  /\ r.captured \in 0..r.generation
  /\ r.obligation \in {None, M0, M1, C} /\ r.intentBase \in {None, M0, M1, C}
  /\ r.queueBase \in {None, M0, M1, C} /\ r.boundBase \in {None, M0, M1, C}
  /\ r.admittedBase \in {None, M0, M1, C} /\ r.offeredBase \in {None, M0, M1, C}
  /\ r.retryOffers \in 0..3 /\ r.deviceRef \in 0..2
StaleProposalUsesAuthoringBase ==
  /\ (r.generation > r.settled /\ ~r.pendingConflict => r.obligation = M0 /\ r.pinned)
  /\ (r.stage \in {"commit", "queue", "clean", "admitted", "ref", "result"}
       => r.intentBase = M0)
  /\ (r.stage \in {"queue", "clean", "admitted", "ref", "result"}
       => r.queueBase = M0)
  /\ (r.stage \in {"admitted", "ref", "result"} => r.boundBase = M0)
NoSilentRemoteReplacement ==
  IF Scenario \in {"held", "held-repair"} THEN
    (r.stage = "done" /\ r.heldKind # "acknowledged" => r.pendingConflict /\ r.heldResult = "remote")
  ELSE
  /\ (r.outcome = "merged" => r.integrationBase = M0)
  /\ (r.outcome = "conflict" => r.mainP = Remote)
  /\ (Scenario \in {"disjoint", "mixed-binary", "mixed-delete", "later-apply"} => Remote \subseteq r.mainP)
OriginCohortsSeparated ==
  r.stage \in {"commit", "queue", "clean", "admitted", "ref", "result"}
    => r.proposalQ = r.naturalQ /\ r.proposalU = {}
Integrated == r.stage \in {"result", "applied"} \/ r.pendingConflict
AuthoredFromNaturalBase == Integrated => r.authored = ActualAuthored
IdentitySetExact == Integrated => r.identities = {x \in r.authored : r.integrationBefore[x] = ProposalTree[x]}
IdentityFilteredPerPath == Integrated => r.divergent = r.authored \ r.identities
InheritedCanonicalRetained == Integrated =>
  \A x \in Paths \ ActualAuthored : MainTree[x] = r.integrationBefore[x]
CleanTextProposalMerged == Scenario \in {"disjoint", "mixed-binary", "mixed-delete", "later-apply"} /\ Integrated => r.outcome = "merged"
MixedProposalMerged == Mixed /\ Integrated => r.outcome = "merged"
RetryAdmissionImmutable == r.stage \in {"admitted", "ref", "result"} => r.admittedBase = r.intentBase
RejectedRetryDidNotMoveState == r.lastRetryOutcome = "rejected" => RetryState = r.rejectedState
OldestBaseSurvivesLaterApply == r.laterApplied /\ r.generation > r.settled => r.obligation = M0
NoDisjointMerge == ~(r.outcome = "merged" /\ r.mainP = Remote \cup Local(r.captured))
NoOverlappingConflict == r.outcome # "conflict"
NoStickySecondEdit == ~r.secondSticky
NoPreMutationSave == r.saveKind # "pre"
NoGateQueuedSave == r.saveKind # "queued"
NoPostApplyFlush == r.saveKind # "flush"
NoCommitCrashRestart == r.restartedSeam # "commit"
NoQueueCrashRestart == r.restartedSeam # "queue"
NoCleanupCrashRestart == r.restartedSeam # "clean"
NoRefCrashRetry == ~(r.postRestartIntegrated /\ r.outcome = "merged" /\ r.integrationBase = M0)
NoHorizonDrain == ~(r.expired /\ r.drained /\ ~r.horizon)
NoSequentialFreshRevert == ~(r.stage = "ordinary" /\ r.freshKnown /\ r.mainQ = {})
NoLaterStickySettlement == ~(r.settled = 2 /\ r.stage = "applied")
NoUntouchedFreshSettlement == ~(r.stage = "ordinary" /\ r.mainU = {"user-u"})
NoDifferentRetryRejected == ~(r.rejectedRetry /\ r.lastRetryOutcome = "rejected" /\ RetryState = r.rejectedState)
NoHorizonCrashRestart == ~(r.restartedSeam # None /\ r.horizon)
NoRejectedThenSameBaseIntegration == ~(r.rejectedRetry /\ r.retry /\ r.outcome = "merged" /\ r.admittedBase = M0)
NoMixedIdentityMerge == ~(Mixed /\ r.outcome = "merged" /\ r.identities = {"b"} /\ r.divergent = {"p"})
NoLaterApplyProposal == ~(r.laterProposal /\ r.stage = "result" /\ r.integrationBase = M0 /\ r.outcome = "merged" /\ "later-remote" \in r.mainP)
NoInheritedAdvance == ~(r.advanced /\ r.outcome = "merged" /\ "new-remote-q" \in r.mainQ)
CompanionActions == {
  "PreMutationSave",
  "GateQueuedSave",
  "PostApplyFlush",
  "ApplyMutation",
  "HorizonElapsed",
  "DrainAdapterQueue",
  "EndHorizon",
  "KnownFreshRevert",
  "UntouchedFreshEdit",
  "StickySecondEdit",
  "CreateCohortCommit",
  "PublishQueue",
  "CleanupJournal",
  "AdmitProposal",
  "AdvanceCanonical",
  "MoveDeviceRef",
  "OfferSameRetryBase",
  "OfferDifferentRetryBase",
  "RetryExistingDeviceCommit",
  "RebindDifferentRetryBase",
  "RejectDifferentRetryBase",
  "IntegrateThreeWay",
  "ApplySettledContent",
  "HandoverPendingConflict",
  "LaterApplyDefersSticky",
  "RecaptureLatestSticky",
  "SettleFreshSequentially",
  "Finish",
  "Crash",
  "Restart",
  "RetirementPublication",
  "LateRetirementSave",
  "NoopSettlement",
  "AcknowledgeProposal",
  "ApplyOwnAcceptedFootprint",
  "AcknowledgeFolderCohort",
  "PrepareOriginalPins",
  "AdvanceHeldCanonical",
  "CorruptCompanion",
  "RepairCompanion",
  "HeldCrash",
  "HoldPDerived",
  "ReplaceHeldP",
  "SettleHeldP",
  "ProposeHeldP"
}
=============================================================================
