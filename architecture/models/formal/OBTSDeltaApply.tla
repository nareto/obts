---- MODULE OBTSDeltaApply ----
EXTENDS Naturals, FiniteSets, TLC

(***************************************************************************
OBTS-FM-002 change-proportional apply and capture companion, architecture
revision 104 (revision 48 plus the accepted-own-commit clean reference of
revisions 94 and 97, the catch-up pass of revision 98 and the kept queued
bytes of revision 104). Refines OBTS-SYNC-DELTA-001 with OBTS-SYNC-ACK-001,
OBTS-SYNC-STALE-001 and OBTS-SAF-002 for one client and a symbolic server.

Values are fresh symbolic file versions per path (0 is the initial version).
`head` is the local commit tree; once every captured change is pushed it is
the pre-apply authoring base M0 of OBTS-SYNC-STALE-001. A push is one atomic
server integration: an unchanged canonical path accepts the local version,
otherwise canonical bytes stay and the local version is preserved (conflict
copy). Every push advances canonical identity even when the tree does not
change. OBTSMainAdvance checks whether that target reuses the admitted device
commit or is a server merge; this model abstracts that identity choice.

Apply admits target T = canonical main only when no captured change awaits
upload. Its footprint is {p : T[p] # M0[p]}; directory intents, policy
changes and held work are abstracted (the contract widens the footprint for
them, and a larger footprint is behavior-preserving). Footprint paths are
re-read in the gate: a path whose visible bytes differ from M0 is deferred,
keeps M0 (or an older sticky base) as its proposal base and stays visible.
Paths outside the footprint are neither read nor written. The ref-only apply
is the empty-footprint case with no sticky obligations; it moves refs only.
Journal, recovery publication, acknowledgement durability, crash and restart
are OBTS-FM-001/FM-002 obligations and are not repeated here.

Watcher hints may be lost. Ordinary capture consumes only durable hints; a
whole-vault metadata inventory may run at any time (startup, resume, request)
and must run before more than InventoryPeriod background cycles elapse.
Byte-identical edits that a metadata inventory cannot see belong to the
scheduled full audit and are outside this model.

Mutants: RefOnlyIgnoresTree moves refs without comparing trees,
PreflightTrustsHints treats unhinted paths as clean instead of re-reading
them, and SkipInventory never runs the scheduled inventory.

Architecture revision 94 adds the in-gate clean reference of an accepted own
commit (OBTS-SYNC-ACK-001). UserReverts lets the user delete what they typed
since the path's base; QueuedRebuild lets a rebuild run while the captured
commit P is queued: it moves `lmain` (local_main) to canonical main and resets
the local head (`headOwn` becomes FALSE), overwrote the paths whose bytes were
still P's with canonical bytes until revision 104, and keeps every other path,
holding those of P's footprint as P-derived work (`held`). Captures wait until the next apply,
as the contract's held work does. After P's push, `taken` holds the paths whose
integration the target carries. A taken path still derives from P when no
rebuild reset the head or the rebuild held it; its file is unedited only if it
equals P's bytes. Every other path keeps the reference of the local head and
local_main. Mutants: CleanAgainstLocalMain also accepts local_main's bytes on
P-derived paths (the rule before R2) and must fail DeletionNotUndone;
CleanIgnoresRebuildWrite treated every taken path as P-derived, although a
rebuild overwrote it, and failed NoPhantomEdit; it is retired in revision 104
(see below). With both features off
the state space is the revision-48 one.

A push integrates each changed path or keeps the server's bytes and preserves
the device's as a conflict; the kept paths (`rejected`) are the `keep_server`
resolution of a conflicted own proposal, which leaves that proposal an ancestor
of the target although the target carries none of its bytes there. A rejected
path is not taken, so it keeps the reference of the local head and local_main.
Mutant CleanTakesRejected treats rejected paths as P-derived (the commit-ancestry
test before this refinement) and must fail NoRebaseOverKeptServer: a file the
user moved or reverted after the capture is deferred and its base moved onto
the bytes the server kept, so the next upload would replace them.

Architecture revision 98 adds the catch-up pass of OBTS-SYNC-ACK-001 behind
CatchupPass. Push records the canonical tree it found (`prior`); when that
tree held a remote change the client had not applied, a catch-up applies it
first (`ApplyCatchupPass`): its footprint is {p : prior[p] # lmain[p]}, it
moves `lmain` to `prior` and resets the head, and P's accepted paths it did not
write stay P-derived (`carried`). The next ApplyFootprint, whose target
carries P, judges them against P's bytes. Mutant CatchupDropsOwn forgets the
carried paths, as the plugin did before revision 98, and must fail
DeletionNotUndone: a file the user deleted after P's capture is written back.
The pass is modeled only where it defers nothing and P has no kept path;
deferral inside catch-up is the catch-up recovery obligation of OBTS-FM-001.
With CatchupPass FALSE the state space is the revision-94 one.

Architecture revision 104 changes what RebuildWhileQueued writes (Recovery
And Rebuild): a path of P's footprint whose bytes are still P's is no longer
overwritten; it keeps P's text and is held as P-derived work like the other
paths of P's footprint, so every path of P's footprint is in `held`. Paths
outside P's footprint still take canonical bytes. Mutant
RebuildOverwritesQueued is the pre-104 rebuild and must fail
QueuedTextVisible (P's text leaves the note at the rebuild) and
OneWriterNoConflict (an edit typed on the overwritten bytes derives from the
pre-P bytes, so with no other writer its upload conflicts with P). The ghost
`ownConflict` records a push that kept the server's bytes on a path whose
canonical bytes were the device's own. The revision-94 mutant
CleanIgnoresRebuildWrite is retired: no rebuild overwrites a path of P any
more, so there is no rebuild-written path for it to misjudge. Because the
rebuild moves `lmain` past the server's bytes, a path the server kept over a
conflicted P (`rejected`) may lie outside {p : T[p] # M0[p]}; the footprint
therefore also covers `rejected`, so a file still holding P's bytes there
takes the server's bytes (the keep_server rule of OBTS-SYNC-ACK-001). Mutant
ResolutionSkipsKept leaves those paths out and must fail NoPhantomEdit: the
file keeps P's bytes and a later capture proposes them again over the
server's.
***************************************************************************)
CONSTANTS Paths, MaxUserEdits, MaxRemoteEdits, InventoryPeriod,
          RefOnlyIgnoresTree, PreflightTrustsHints, SkipInventory,
          UserReverts, QueuedRebuild, CleanAgainstLocalMain, RebuildOverwritesQueued,
          CleanTakesRejected, CatchupPass, CatchupDropsOwn, ResolutionSkipsKept

ASSUME IsFiniteSet(Paths) /\ Paths # {}
ASSUME MaxUserEdits \in Nat /\ MaxRemoteEdits \in Nat
ASSUME InventoryPeriod \in Nat /\ InventoryPeriod > 0
ASSUME RefOnlyIgnoresTree \in BOOLEAN /\ PreflightTrustsHints \in BOOLEAN /\ SkipInventory \in BOOLEAN
ASSUME UserReverts \in BOOLEAN /\ QueuedRebuild \in BOOLEAN
ASSUME CleanAgainstLocalMain \in BOOLEAN /\ RebuildOverwritesQueued \in BOOLEAN
ASSUME CleanTakesRejected \in BOOLEAN /\ ResolutionSkipsKept \in BOOLEAN
ASSUME CatchupPass \in BOOLEAN /\ CatchupDropsOwn \in BOOLEAN

Values == 0..(MaxUserEdits + MaxRemoteEdits)
CycleCap == InventoryPeriod + 1
ApplyKinds == {"none", "ref-only", "footprint"}

VARIABLES
  server,      \* canonical main tree
  epoch,       \* canonical main commit counter
  preserved,   \* local versions integrated or conflict-preserved by the server
  disk,        \* visible local vault
  head,        \* local commit tree; M0 once every capture is pushed
  abase,       \* per-path proposal base
  stale,       \* paths whose sticky base outlives an apply (OBTS-SYNC-STALE-001)
  pushed,      \* no captured change awaits upload
  applied,     \* canonical commit counter last applied locally
  hinted,      \* durable watcher hints
  missed,      \* ghost: paths whose latest edit event was lost
  dirty,       \* ghost: paths edited since their last capture
  latest,      \* ghost: latest user-authored version per path (0 = none)
  userEdits,
  remoteEdits,
  cycles,      \* background cycles since the last whole-vault inventory
  age,         \* background cycles the oldest missed edit has waited
  lastApply,   \* ghost witness of the latest apply
  rescued,     \* ghost: an inventory captured an edit whose event was lost
  lmain,       \* local_main tree; read only after a rebuild reset the head
  headOwn,     \* the local head still names the own captured commit
  held,        \* paths a rebuild kept as P-derived work
  taken,       \* paths of the last push whose integration the target carries
  deleted,     \* ghost: own text the user deleted on the path (0 = none)
  undone,      \* ghost: an apply wrote a deleted own text back
  rejected,    \* paths of the last push whose bytes the server kept (keep_server)
  rebasedRejected, \* ghost: an apply moved a deferred path's base onto kept bytes
  prior,       \* canonical tree the last push found (an earlier catch-up target)
  priorPending, \* that tree holds a remote change not yet applied
  carried,     \* P's accepted paths a catch-up pass left unwritten
  carriedDeferred, \* ghost: an apply deferred a carried path the user deleted
  ownConflict, \* ghost: a push conflicted where main held no other writer's bytes
  remoteValues \* ghost: versions another writer put on main

vars == <<server, epoch, preserved, disk, head, abase, stale, pushed, applied,
          hinted, missed, dirty, latest, userEdits, remoteEdits, cycles, age,
          lastApply, rescued, lmain, headOwn, held, taken, deleted, undone,
          rejected, rebasedRejected, prior, priorPending, carried, carriedDeferred,
          ownConflict, remoteValues>>

Catchup == <<prior, priorPending, carried, carriedDeferred, ownConflict, remoteValues>>

Fresh == 1 + userEdits + remoteEdits
\* Pre-apply authoring base M0: the own head, or local_main after a rebuild.
M0 == IF headOwn THEN head ELSE lmain
\* A path the server kept over a conflicted P is covered even when a rebuild
\* already moved local_main past the server's bytes (revision 104).
Footprint == {p \in Paths : server[p] # M0[p]} \cup (IF ResolutionSkipsKept THEN {} ELSE rejected)
CanApply == pushed /\ applied # epoch
\* The path's bytes derive from P's accepted bytes (OBTS-SYNC-ACK-001).
OwnDerived(p) ==
  /\ (p \in taken \/ (CleanTakesRejected /\ p \in rejected))
  /\ (headOwn \/ p \in held \/ (p \in carried /\ ~CatchupDropsOwn))
  /\ ~CleanAgainstLocalMain
GateClean(p) ==
  IF PreflightTrustsHints THEN p \notin hinted
  ELSE IF OwnDerived(p) THEN disk[p] = head[p]
  ELSE disk[p] \in {head[p], M0[p]}

Init ==
  /\ server = [p \in Paths |-> 0]
  /\ epoch = 0
  /\ preserved = {}
  /\ disk = [p \in Paths |-> 0]
  /\ head = [p \in Paths |-> 0]
  /\ abase = [p \in Paths |-> 0]
  /\ stale = {}
  /\ pushed = TRUE
  /\ applied = 0
  /\ hinted = {}
  /\ missed = {}
  /\ dirty = {}
  /\ latest = [p \in Paths |-> 0]
  /\ userEdits = 0
  /\ remoteEdits = 0
  /\ cycles = 0
  /\ age = 0
  /\ lastApply = [kind |-> "none", deferred |-> {}, untouched |-> {}]
  /\ rescued = FALSE
  /\ lmain = [p \in Paths |-> 0]
  /\ headOwn = TRUE
  /\ held = {}
  /\ taken = {}
  /\ deleted = [p \in Paths |-> 0]
  /\ undone = FALSE
  /\ rejected = {}
  /\ rebasedRejected = FALSE
  /\ prior = [p \in Paths |-> 0]
  /\ priorPending = FALSE
  /\ carried = {}
  /\ carriedDeferred = FALSE
  /\ ownConflict = FALSE
  /\ remoteValues = {}

UserEdit(p, delivered) ==
  /\ userEdits < MaxUserEdits
  /\ disk' = [disk EXCEPT ![p] = Fresh]
  /\ latest' = [latest EXCEPT ![p] = Fresh]
  /\ dirty' = dirty \cup {p}
  /\ hinted' = IF delivered THEN hinted \cup {p} ELSE hinted
  /\ missed' = IF delivered THEN missed \ {p} ELSE missed \cup {p}
  /\ userEdits' = userEdits + 1
  /\ deleted' = [deleted EXCEPT ![p] = 0]
  /\ UNCHANGED <<server, epoch, preserved, head, abase, stale, pushed, applied,
                 remoteEdits, cycles, age, lastApply, rescued, lmain, headOwn,
                 held, taken, undone, rejected,
                 rebasedRejected, Catchup>>

\* The watcher delivered a durable hint for the edit.
UserEditHinted == \E p \in Paths : UserEdit(p, TRUE)

\* The edit's watcher event was lost (backgrounded app, platform drop).
UserEditMissedHint == \E p \in Paths : UserEdit(p, FALSE)

\* The user deletes what they typed since the path's base: the file again
\* holds the base's bytes. Nothing user-authored is left to keep on the path;
\* the deletion itself is what DeletionNotUndone protects. A revert to an
\* older sticky base is the known-fresh revert of OBTSStaleProposal, not here.
UserRevert ==
  /\ UserReverts
  /\ userEdits < MaxUserEdits
  /\ \E p \in Paths \ stale :
       /\ disk[p] # abase[p]
       /\ disk' = [disk EXCEPT ![p] = abase[p]]
       /\ deleted' = [deleted EXCEPT ![p] = disk[p]]
       /\ latest' = [latest EXCEPT ![p] = 0]
       /\ dirty' = dirty \cup {p}
       /\ hinted' = hinted \cup {p}
       /\ missed' = missed \ {p}
  /\ userEdits' = userEdits + 1
  /\ UNCHANGED <<server, epoch, preserved, head, abase, stale, pushed, applied,
                 remoteEdits, cycles, age, lastApply, rescued, lmain, headOwn,
                 held, taken, undone, rejected,
                 rebasedRejected, Catchup>>

\* Rebuild from server main while the captured commit P is queued. A path
\* outside P's footprint that the user left alone takes canonical bytes; every
\* path of P's footprint keeps its bytes, P's own included, and is held as
\* P-derived work (revision 104). local_main and the local head move to
\* canonical main. An overwritten path's deletion context is gone. Mutant
\* RebuildOverwritesQueued also writes the paths still holding P's bytes.
RebuildWhileQueued ==
  /\ QueuedRebuild
  /\ ~pushed
  /\ headOwn
  \* The plugin refuses a rebuild while a conflict awaits review (revision 104).
  /\ rejected = {}
  /\ LET Clean == {p \in Paths : disk[p] = head[p]}
         OwnPaths == {p \in Paths : head[p] # abase[p]}
         Written == IF RebuildOverwritesQueued THEN Clean ELSE Clean \ OwnPaths
     IN /\ disk' = [p \in Paths |-> IF p \in Written THEN server[p] ELSE disk[p]]
        /\ held' = OwnPaths \ Written
        /\ deleted' = [p \in Paths |-> IF p \in Written THEN 0 ELSE deleted[p]]
  /\ lmain' = server
  /\ headOwn' = FALSE
  /\ UNCHANGED <<server, epoch, preserved, head, abase, stale, pushed, applied,
                 hinted, missed, dirty, latest, userEdits, remoteEdits, cycles,
                 age, lastApply, rescued, taken, undone, rejected,
                 rebasedRejected, Catchup>>

CaptureSet(S) ==
  /\ head' = [p \in Paths |-> IF p \in S THEN disk[p] ELSE head[p]]
  /\ pushed' = (pushed /\ \A p \in S : disk[p] = head[p])
  /\ dirty' = dirty \ S
  /\ hinted' = hinted \ S
  /\ missed' = missed \ S

\* Ordinary background capture reads only hinted paths. After a rebuild
\* reset the head, held work waits for the apply of P's result.
HintCapture ==
  /\ headOwn
  /\ hinted # {}
  /\ CaptureSet(hinted)
  /\ age' = IF missed \ hinted = {} THEN 0 ELSE age
  /\ UNCHANGED <<server, epoch, preserved, disk, abase, stale, applied, latest,
                 userEdits, remoteEdits, cycles, lastApply, rescued, lmain,
                 headOwn, held, taken, deleted, undone, rejected,
                 rebasedRejected, Catchup>>

\* Whole-vault metadata inventory: startup, resume, invalid scan state,
\* request, or the bounded schedule.
Inventory ==
  /\ ~SkipInventory
  /\ headOwn
  /\ CaptureSet(Paths)
  /\ cycles' = 0
  /\ age' = 0
  /\ rescued' = (rescued \/ \E p \in missed : disk[p] # head[p])
  /\ UNCHANGED <<server, epoch, preserved, disk, abase, stale, applied, latest,
                 userEdits, remoteEdits, lastApply, lmain, headOwn, held, taken,
                 deleted, undone, rejected,
                 rebasedRejected, Catchup>>

\* One background cycle elapses; the schedule forces an inventory first.
Tick ==
  /\ cycles < (IF SkipInventory THEN CycleCap ELSE InventoryPeriod)
  /\ cycles' = cycles + 1
  /\ age' = IF missed = {} THEN 0 ELSE age + 1
  /\ UNCHANGED <<server, epoch, preserved, disk, head, abase, stale, pushed,
                 applied, hinted, missed, dirty, latest, userEdits, remoteEdits,
                 lastApply, rescued, lmain, headOwn, held, taken, deleted, undone, rejected,
                 rebasedRejected, Catchup>>

\* Another client's accepted proposal changes canonical main.
RemoteEdit ==
  /\ remoteEdits < MaxRemoteEdits
  /\ \E p \in Paths : server' = [server EXCEPT ![p] = Fresh]
  /\ epoch' = epoch + 1
  /\ remoteEdits' = remoteEdits + 1
  /\ remoteValues' = remoteValues \cup {Fresh}
  /\ UNCHANGED <<preserved, disk, head, abase, stale, pushed, applied, hinted,
                 missed, dirty, latest, userEdits, cycles, age, lastApply, rescued,
                 lmain, headOwn, held, taken, deleted, undone, rejected,
                 rebasedRejected, prior, priorPending, carried, carriedDeferred, ownConflict>>

\* Upload and server integration of every captured change. With reverts or
\* rebuilds, values repeat, so an accepted path's base must become the
\* accepted bytes (the next upload derives from them and settles its sticky
\* obligation); fresh values made that move unobservable in revision 48.
Push ==
  /\ ~pushed
  /\ LET changes == {p \in Paths : head[p] # abase[p]}
         accepted == {p \in changes : server[p] = abase[p]}
         kept == changes \ accepted
         tracked == UserReverts \/ QueuedRebuild
     IN /\ server' = [p \in Paths |->
                        IF p \in changes /\ server[p] = abase[p] THEN head[p] ELSE server[p]]
        /\ preserved' = preserved \cup {head[p] : p \in changes}
        /\ taken' = IF tracked THEN (taken \ kept) \cup accepted ELSE taken
        /\ rejected' = IF tracked THEN (rejected \ accepted) \cup kept ELSE rejected
        /\ abase' = IF tracked THEN [p \in Paths |-> IF p \in accepted THEN head[p] ELSE abase[p]]
                    ELSE abase
        /\ stale' = IF tracked THEN stale \ accepted ELSE stale
        \* No other writer put main's bytes there: only the device's stale base conflicts.
        /\ ownConflict' = (ownConflict \/ \E p \in kept : server[p] \notin remoteValues)
  /\ epoch' = epoch + 1
  /\ pushed' = TRUE
  \* A remote change the client has not applied makes the found tree an
  \* earlier catch-up target; an earlier own integration not yet applied is
  \* outside the catch-up pass modeled here.
  /\ prior' = IF CatchupPass THEN server ELSE prior
  /\ priorPending' = (CatchupPass /\ applied # epoch /\ taken = {})
  /\ UNCHANGED <<disk, head, applied, hinted, missed, dirty, latest,
                 userEdits, remoteEdits, cycles, age, lastApply, rescued, lmain,
                 headOwn, held, deleted, undone, rebasedRejected, carried, carriedDeferred,
                 remoteValues>>

\* Empty footprint and no sticky obligation: move refs and acknowledge only.
ApplyRefOnly ==
  /\ CanApply
  /\ stale = {}
  /\ RefOnlyIgnoresTree \/ Footprint = {}
  /\ head' = server
  /\ abase' = server
  /\ applied' = epoch
  /\ lastApply' = [kind |-> "ref-only", deferred |-> {}, untouched |-> dirty]
  /\ headOwn' = TRUE
  /\ held' = {}
  /\ taken' = {}
  /\ rejected' = {}
  /\ lmain' = IF CatchupPass THEN server ELSE lmain
  /\ priorPending' = FALSE
  /\ carried' = {}
  /\ UNCHANGED <<server, epoch, preserved, disk, stale, pushed, hinted, missed,
                 dirty, latest, userEdits, remoteEdits, cycles, age, rescued,
                 deleted, undone, rebasedRejected, prior, carriedDeferred, ownConflict, remoteValues>>

\* Footprint-scoped apply with in-gate re-read of every footprint path. A
\* deferred P-derived path is ordinary work on P's accepted bytes, which the
\* target carries: its base is the target's entry, not an older sticky base.
ApplyFootprint ==
  /\ CanApply
  /\ LET F == Footprint
         W == {p \in F : GateClean(p)}
         D == F \ W
         Own == {p \in D : OwnDerived(p)}
         Sticky == {p \in stale : p \in dirty}
         \* A held path derives from P's capture, not from local_main: where the
         \* server kept its bytes over P, it keeps P's recorded fallback base.
         Base(p) == IF p \in Sticky THEN abase[p]
                    ELSE IF p \in D \ Own THEN (IF p \in held THEN abase[p] ELSE M0[p])
                    ELSE server[p]
     IN /\ disk' = [p \in Paths |-> IF p \in W THEN server[p] ELSE disk[p]]
        /\ abase' = [p \in Paths |-> Base(p)]
        /\ stale' = Sticky \cup (D \ Own)
        /\ lastApply' = [kind |-> "footprint", deferred |-> D, untouched |-> dirty \ F]
        /\ undone' = (undone \/ \E p \in W : deleted[p] # 0 /\ server[p] = deleted[p])
        /\ rebasedRejected' = (rebasedRejected \/ \E p \in D \cap rejected : Base(p) = server[p])
        /\ carriedDeferred' = (carriedDeferred \/ \E p \in D : p \in carried /\ deleted[p] # 0)
  /\ head' = server
  /\ applied' = epoch
  /\ headOwn' = TRUE
  /\ held' = {}
  /\ taken' = {}
  /\ rejected' = {}
  /\ lmain' = IF CatchupPass THEN server ELSE lmain
  /\ priorPending' = FALSE
  /\ carried' = {}
  /\ UNCHANGED <<server, epoch, preserved, pushed, hinted, missed, dirty, latest,
                 userEdits, remoteEdits, cycles, age, rescued, deleted, prior, ownConflict, remoteValues>>

\* OBTS-SYNC-ACK-001 catch-up pass: apply the earlier canonical tree the push
\* found, before the target that carries P. It writes only its footprint over
\* local_main, re-read in the gate against the local head and local_main, then
\* moves local_main to that tree and resets the head. P's accepted paths it did
\* not write still hold P's bytes and stay P-derived for the next apply.
ApplyCatchupPass ==
  /\ CatchupPass
  /\ pushed
  /\ priorPending
  /\ headOwn
  /\ rejected = {}
  \* Revision 104: a sticky-stale path left by the previous apply is deferred
  \* work, outside the pass modeled here (catch-up recovery of OBTS-FM-001).
  /\ stale = {}
  /\ LET F == {p \in Paths : prior[p] # lmain[p]}
     IN /\ \A p \in F : disk[p] \in {head[p], lmain[p]}
        /\ disk' = [p \in Paths |-> IF p \in F THEN prior[p] ELSE disk[p]]
        /\ carried' = taken \ F
        /\ undone' = (undone \/ \E p \in F : deleted[p] # 0 /\ prior[p] = deleted[p])
  /\ lmain' = prior
  /\ headOwn' = FALSE
  /\ priorPending' = FALSE
  /\ UNCHANGED <<server, epoch, preserved, head, abase, stale, pushed, applied,
                 hinted, missed, dirty, latest, userEdits, remoteEdits, cycles,
                 age, lastApply, rescued, held, taken, deleted, rejected,
                 rebasedRejected, prior, carriedDeferred, ownConflict, remoteValues>>

Next ==
  \/ UserEditHinted
  \/ UserEditMissedHint
  \/ UserRevert
  \/ RebuildWhileQueued
  \/ HintCapture
  \/ Inventory
  \/ Tick
  \/ RemoteEdit
  \/ Push
  \/ ApplyRefOnly
  \/ ApplyFootprint
  \/ ApplyCatchupPass

Spec == Init /\ [][Next]_vars

LiveSpec ==
  /\ Spec
  /\ WF_vars(HintCapture)
  /\ WF_vars(Inventory)
  /\ WF_vars(Push)
  /\ WF_vars(ApplyFootprint)

TypeOK ==
  /\ server \in [Paths -> Values]
  /\ epoch \in Nat
  /\ preserved \subseteq Values
  /\ disk \in [Paths -> Values]
  /\ head \in [Paths -> Values]
  /\ abase \in [Paths -> Values]
  /\ stale \subseteq Paths
  /\ pushed \in BOOLEAN
  /\ applied \in Nat
  /\ hinted \subseteq Paths
  /\ missed \subseteq Paths
  /\ dirty \subseteq Paths
  /\ latest \in [Paths -> Values]
  /\ userEdits \in 0..MaxUserEdits
  /\ remoteEdits \in 0..MaxRemoteEdits
  /\ cycles \in 0..CycleCap
  /\ age \in 0..CycleCap
  /\ lastApply \in [kind : ApplyKinds, deferred : SUBSET Paths, untouched : SUBSET Paths]
  /\ rescued \in BOOLEAN
  /\ lmain \in [Paths -> Values]
  /\ headOwn \in BOOLEAN
  /\ held \subseteq Paths
  /\ taken \subseteq Paths
  /\ deleted \in [Paths -> Values]
  /\ undone \in BOOLEAN
  /\ rejected \subseteq Paths
  /\ rebasedRejected \in BOOLEAN
  /\ prior \in [Paths -> Values]
  /\ priorPending \in BOOLEAN
  /\ carried \subseteq Paths
  /\ carriedDeferred \in BOOLEAN
  /\ ownConflict \in BOOLEAN
  /\ remoteValues \subseteq Values

\* OBTS-SAF-002: the latest local version stays visible, captured, or preserved by the server.
NoLocalEditLost ==
  \A p \in Paths :
    latest[p] # 0 => (latest[p] = disk[p] \/ latest[p] = head[p] \/ latest[p] \in preserved)

\* Moving refs never makes unchanged visible bytes look like a local edit
\* (which a later capture would upload as a revert of canonical content).
\* Between a catch-up pass and the next apply, a carried path's reference is
\* P's bytes, which it still holds.
\* After a rebuild, a held path's reference is P's bytes too (revision 104).
VisibleRef(p) == IF ~headOwn /\ (p \in carried \/ p \in held) THEN head[p] ELSE M0[p]
\* Since revision 104 a held path the user reverted to P's recorded base keeps
\* that base when the server kept its bytes over P; a file equal to its own
\* sticky base is no edit, since its proposal merges to the server's bytes.
NoPhantomEdit ==
  \A p \in Paths \ dirty : disk[p] = VisibleRef(p) \/ (p \in stale /\ disk[p] = abase[p])

\* OBTS-SYNC-ACK-001: an apply never writes back own text the user deleted
\* after it was captured; the deletion reaches main through the next capture.
DeletionNotUndone == ~undone

\* OBTS-SYNC-ACK-001: a deferred file is proposed on top of the target only
\* where the target carries P's accepted bytes. Where the server kept its own
\* bytes over P (keep_server), the file's bytes do not derive from the target,
\* and moving its base there would let the next upload replace the kept bytes.
NoRebaseOverKeptServer == ~rebasedRejected

\* Recovery And Rebuild: until the next apply, a rebuild leaves P's text in
\* every path of P's footprint the user did not change after the capture.
QueuedTextVisible ==
  ~headOwn => \A p \in Paths \ dirty : head[p] # abase[p] => disk[p] = head[p]

\* Writing alone never conflicts: a push is kept off main only where main's
\* bytes came from another writer, never where they are the device's own.
OneWriterNoConflict == ~ownConflict

\* A deferred path keeps a base no newer than M0 until its edit settles. Since
\* revision 104 a held path the user reverted to P's recorded base before the
\* apply is deferred at that base and its capture repeats it, so a base equal
\* to the captured head is a violation only when it is the applied target's.
StaleBaseRetained ==
  \A p \in stale : abase[p] # head[p] \/ p \notin dirty \/ abase[p] # server[p]

\* The schedule bounds how long a lost watcher event can delay capture.
MissedEditBoundedDelay == age <= InventoryPeriod

SafetyInvariant ==
  /\ TypeOK
  /\ NoLocalEditLost
  /\ NoPhantomEdit
  /\ StaleBaseRetained
  /\ MissedEditBoundedDelay
  /\ DeletionNotUndone
  /\ NoRebaseOverKeptServer

EditsEventuallyCaptured == \A p \in Paths : (p \in dirty) ~> (p \notin dirty)
EventuallyConverged == <>[](dirty = {} /\ pushed /\ applied = epoch)

\* Reachability targets (each is violated by its witness).
NoRefOnlyApply == lastApply.kind # "ref-only"
NoDeferredFootprintPath == lastApply.deferred = {}
NoUntouchedEditAcrossApply == ~(lastApply.kind = "footprint" /\ lastApply.untouched \cap missed # {})
NoMissedEditRescued == ~rescued
\* The apply after a catch-up pass defers a carried path the user deleted.
NoCarriedDeletionDeferred == ~carriedDeferred
\* A rebuild kept P's text on a path of P's footprint (revision 104).
NoQueuedTextKept ==
  ~(~headOwn /\ ~pushed /\ \E p \in held : p \notin dirty /\ disk[p] = head[p] /\ head[p] # lmain[p])
NoOwnDeletionDeferred ==
  ~(lastApply.kind = "footprint" /\ \E p \in lastApply.deferred : deleted[p] # 0 /\ p \notin stale)

CompanionActions == {
  "UserEditHinted",
  "UserEditMissedHint",
  "UserRevert",
  "RebuildWhileQueued",
  "HintCapture",
  "Inventory",
  "Tick",
  "RemoteEdit",
  "Push",
  "ApplyRefOnly",
  "ApplyFootprint",
  "ApplyCatchupPass"
}
=============================================================================
