---- MODULE OBTSApplyLock ----
EXTENDS Naturals, FiniteSets, TLC

(***************************************************************************
FM001 companion; architecture revision 112.
Refines OBTS-PER-LOCK-001 with the preservation obligations of OBTS-SAF-001,
OBTS-SAF-002 and OBTS-SAF-005.

A phone or tablet app: two plugin instances ("old", and "new" after a reload
or an update) share one app process and its operation slot. No other program
syncs the folder; the contract states this platform assumption and the model
does not prove it. Desktop and headless clients clear no lock without a
journal, so they are not modelled.

An apply takes the lock, computes its footprint, publishes its journal and,
when it has a file to write, a recovery bundle that names it. Then it writes,
moves the main and the local ref, records the state, writes the
acknowledgement, archives its pre-images, removes the journal and releases the
lock. The app may be killed between any two steps, and storage may lose the
journal of a killed apply. A foreign marker is a managed headless or unknown
one; its owner counts as alive for ever.

The device starts synced ("A" is recorded), in the first setup of a new vault
(no main recorded, no refs), or paired again (no main recorded, refs of the
earlier pairing). A setup apply always has a file to write.

An operation recovers a journal or tries to clear a lock without one at its
startup, then settles a pending acknowledgement, tries again, and only then is
ready: it finishes a setup whose main is recorded, ends with nothing to apply,
takes the lock, or blocks because a lock is left. Only the last step fails the
operation, so a lock whose apply is still unacknowledged at startup does not.

Clearing an orphan lock is one step for every read of evidence, one for the
last read of the marker and one for the removal, which removes whatever lock
is there. The model proves no filesystem, adapter or platform property.
***************************************************************************)

CONSTANTS ForeignMarker, JournalLoss, Mutation
ASSUME ForeignMarker \in BOOLEAN /\ JournalLoss \in BOOLEAN
ASSUME Mutation \in {"none", "ignore-slot", "ignore-marker-shape", "ignore-bundle",
                     "ignore-displaced", "ignore-refs", "trust-target",
                     "setup-without-bundle", "lock-before-acknowledgement"}

Actors == {"old", "new"}
NoSlot == "free"
NoMain == "none"
Mains == {"A", "B"}
NoApply == 0
Foreign == 9
Ids == 1..2
MaxCrashes == 1

VARIABLE s
vars == <<s>>

Start(main, ref, setup) ==
  [slot |-> NoSlot, reloaded |-> FALSE, crashes |-> 0,
   pc |-> [a \in Actors |-> "idle"], cur |-> [a \in Actors |-> NoApply],
   seen |-> [a \in Actors |-> NoApply], read |-> [a \in Actors |-> NoMain],
   after |-> [a \in Actors |-> "idle"],
   lock |-> NoApply, journal |-> NoApply, next |-> 1,
   target |-> [i \in Ids |-> NoMain], files |-> [i \in Ids |-> FALSE],
   main |-> main, refMain |-> ref, refLocal |-> ref, setup |-> setup,
   ack |-> FALSE, bundles |-> {}, displaced |-> {},
   wrote |-> {}, half |-> {}, moved |-> {}, recorded |-> {}, completed |-> {},
   liveTaken |-> FALSE, unsettled |-> FALSE, abandoned |-> FALSE,
   cleared |-> "no", blockedBy |-> "nothing"]

Init ==
  \/ s = Start("A", "A", FALSE)
  \/ s = Start(NoMain, NoMain, TRUE)
  \/ s = Start(NoMain, "A", TRUE)

Applying == {"locked", "journaled", "bundled", "writing", "written", "mainMoved",
             "refsMoved", "recorded", "acknowledged", "archived", "unlocking"}
Alive(id) == id = Foreign \/ \E a \in Actors: s.pc[a] \in Applying /\ s.cur[a] = id
Quiet == \A a \in Actors: s.pc[a] = "idle"
Loaded(a) == IF s.reloaded THEN a = "new" ELSE a = "old"
Go(a, step) == [s EXCEPT !.pc[a] = step]
Leave(a) == [s EXCEPT !.pc[a] = "idle", !.cur[a] = NoApply, !.seen[a] = NoApply,
               !.read[a] = NoMain, !.after[a] = "idle", !.slot = IF s.slot = a THEN NoSlot ELSE s.slot]

(***************************************************************************
Operations and applies.
***************************************************************************)

StartOperation(a) ==
  /\ s.pc[a] = "idle" /\ Loaded(a)
  /\ s.slot = NoSlot \/ Mutation = "ignore-slot"
  /\ s' = [s EXCEPT !.pc[a] = "startup", !.slot = IF s.slot = NoSlot THEN a ELSE s.slot]

\* An update or a reload: the old instance keeps running what it started.
ReloadPlugin ==
  /\ ~s.reloaded
  /\ s' = [s EXCEPT !.reloaded = TRUE]

TryToClear(a, after) == [Go(a, "readJournal") EXCEPT !.after[a] = after]

StartWithoutJournal(a) ==
  /\ s.pc[a] = "startup" /\ s.journal = NoApply
  /\ s' = IF s.lock = NoApply THEN Go(a, "admission") ELSE TryToClear(a, "admission")

\* The order that fails: the lock must be gone before the acknowledgement that
\* explains it is settled.
CheckLockTooEarly(a) ==
  /\ Mutation = "lock-before-acknowledgement"
  /\ s.pc[a] = "admission" /\ s.lock # NoApply
  /\ s' = TryToClear(a, "early")

SettleAcknowledgement(a) ==
  /\ s.pc[a] = "admission"
  /\ s.lock = NoApply \/ Mutation # "lock-before-acknowledgement"
  /\ s' = [IF s.lock = NoApply THEN Go(a, "ready") ELSE TryToClear(a, "ready") EXCEPT !.ack = FALSE]

SetupApplied == s.setup /\ s.main # NoMain

FinishSetup(a) ==
  /\ s.pc[a] = "ready" /\ SetupApplied
  /\ s' = [Leave(a) EXCEPT !.setup = FALSE]

EndOperation(a) ==
  /\ s.pc[a] = "ready" /\ ~SetupApplied
  /\ s' = Leave(a)

Block(a) == [Leave(a) EXCEPT !.blockedBy = IF s.ack THEN "acknowledgement" ELSE "evidence"]

BlockOnLock(a) ==
  /\ s.pc[a] = "ready" /\ ~SetupApplied /\ s.lock # NoApply
  /\ s' = Block(a)

TakeLock(a) ==
  /\ s.pc[a] = "ready" /\ ~SetupApplied /\ s.lock = NoApply /\ s.next \in Ids
  /\ \E target \in Mains, files \in BOOLEAN:
       /\ s.main = NoMain => files \/ Mutation = "setup-without-bundle"
       /\ target = s.main => files
       /\ s' = [s EXCEPT !.pc[a] = "locked", !.cur[a] = s.next, !.lock = s.next,
                  !.next = s.next + 1, !.target[s.next] = target, !.files[s.next] = files]

FailPreparation(a) ==
  /\ s.pc[a] = "locked"
  /\ s' = [Leave(a) EXCEPT !.lock = IF s.lock = s.cur[a] THEN NoApply ELSE s.lock]

PublishJournal(a) ==
  /\ s.pc[a] = "locked"
  /\ s' = [Go(a, "journaled") EXCEPT !.journal = s.cur[a]]

PublishBundle(a) ==
  /\ s.pc[a] = "journaled"
  /\ s' = IF s.files[s.cur[a]]
       THEN [Go(a, "bundled") EXCEPT !.bundles = s.bundles \cup
               {[id |-> s.cur[a], prior |-> s.main, target |-> s.target[s.cur[a]]]}]
       ELSE Go(a, "written")

\* A replaced file leaves a displaced pre-image, a created one does not.
WriteFirstFile(a) ==
  /\ s.pc[a] = "bundled"
  /\ \E replaces \in BOOLEAN:
       s' = [Go(a, "writing") EXCEPT !.wrote = s.wrote \cup {s.cur[a]}, !.half = s.half \cup {s.cur[a]},
               !.displaced = IF replaces THEN s.displaced \cup {s.cur[a]} ELSE s.displaced]

FinishWrites(a) ==
  /\ s.pc[a] = "writing"
  /\ s' = [Go(a, "written") EXCEPT !.half = s.half \ {s.cur[a]}]

MoveMainRef(a) ==
  /\ s.pc[a] = "written"
  /\ s' = [Go(a, "mainMoved") EXCEPT !.refMain = s.target[s.cur[a]],
             !.moved = IF s.refMain # s.target[s.cur[a]] THEN s.moved \cup {s.cur[a]} ELSE s.moved]

MoveLocalRef(a) ==
  /\ s.pc[a] = "mainMoved"
  /\ s' = [Go(a, "refsMoved") EXCEPT !.refLocal = s.target[s.cur[a]],
             !.moved = IF s.refLocal # s.target[s.cur[a]] THEN s.moved \cup {s.cur[a]} ELSE s.moved]

RecordState(a) ==
  /\ s.pc[a] = "refsMoved"
  /\ s' = [Go(a, "recorded") EXCEPT !.main = s.target[s.cur[a]], !.recorded = s.recorded \cup {s.cur[a]}]

WriteAcknowledgement(a) ==
  /\ s.pc[a] = "recorded"
  /\ s' = [Go(a, "acknowledged") EXCEPT !.ack = TRUE]

ArchivePreimages(a) ==
  /\ s.pc[a] = "acknowledged"
  /\ s' = [Go(a, "archived") EXCEPT !.displaced = s.displaced \ {s.cur[a]}]

RemoveJournal(a) ==
  /\ s.pc[a] = "archived"
  /\ s' = [Go(a, "unlocking") EXCEPT !.journal = NoApply]

ReleaseLock(a) ==
  /\ s.pc[a] = "unlocking"
  /\ s' = [Leave(a) EXCEPT !.lock = IF s.lock = s.cur[a] THEN NoApply ELSE s.lock,
             !.completed = s.completed \cup {s.cur[a]}]

(***************************************************************************
Interruptions and what else can be found in the vault.
***************************************************************************)

KillApp ==
  /\ s.crashes < MaxCrashes /\ ~Quiet
  /\ s' = [s EXCEPT !.crashes = s.crashes + 1, !.slot = NoSlot, !.reloaded = FALSE,
             !.pc = [a \in Actors |-> "idle"], !.cur = [a \in Actors |-> NoApply],
             !.seen = [a \in Actors |-> NoApply], !.read = [a \in Actors |-> NoMain],
             !.after = [a \in Actors |-> "idle"]]

LoseJournal ==
  /\ JournalLoss /\ s.crashes > 0 /\ Quiet /\ s.journal # NoApply
  /\ s' = [s EXCEPT !.journal = NoApply]

InstallForeignMarker ==
  /\ ForeignMarker /\ Quiet /\ s.lock = NoApply /\ s.journal = NoApply
  /\ s' = [s EXCEPT !.lock = Foreign]

\* Restart recovery of a readable journal; every step it repeats is idempotent.
ResumeJournal(a) ==
  /\ s.pc[a] = "startup" /\ s.journal # NoApply /\ s.lock \in {NoApply, s.journal}
  /\ s' = [Go(a, IF s.journal \in s.recorded THEN "recorded" ELSE "journaled") EXCEPT
             !.cur[a] = s.journal, !.lock = s.journal]

(***************************************************************************
Clearing a lock without a journal. Each read that fails keeps the lock.
***************************************************************************)

KeepLock(a) == IF s.after[a] = "early" THEN Block(a)
  ELSE [Go(a, s.after[a]) EXCEPT !.after[a] = "idle", !.seen[a] = NoApply, !.read[a] = NoMain]
Proceed(a, to, proven) == IF proven THEN Go(a, to) ELSE KeepLock(a)

ReadJournalAbsent(a) ==
  /\ s.pc[a] = "readJournal"
  /\ s' = Proceed(a, "readAck", s.journal = NoApply)

ReadAcknowledgementAbsent(a) ==
  /\ s.pc[a] = "readAck"
  /\ s' = Proceed(a, "readMarker", ~s.ack)

ReadMarker(a) ==
  /\ s.pc[a] = "readMarker"
  /\ s' = IF s.lock \in Ids \/ (s.lock = Foreign /\ Mutation = "ignore-marker-shape")
       THEN [Go(a, "readDisplaced") EXCEPT !.seen[a] = s.lock] ELSE KeepLock(a)

ReadDisplacedAbsent(a) ==
  /\ s.pc[a] = "readDisplaced"
  /\ s' = Proceed(a, "readState", s.displaced = {} \/ Mutation = "ignore-displaced")

ReadState(a) ==
  /\ s.pc[a] = "readState"
  /\ s' = [Go(a, "readRefs") EXCEPT !.read[a] = s.main]

\* With a recorded main both refs must name it. Without one the refs of an
\* earlier pairing prove nothing by their value, so the open setup and the
\* missing bundle carry the proof, and one ref alone is a move cut short.
ReadRefs(a) ==
  /\ s.pc[a] = "readRefs"
  /\ s' = Proceed(a, "readBundles",
       \/ Mutation = "ignore-refs"
       \/ s.read[a] # NoMain /\ s.refMain = s.read[a] /\ s.refLocal = s.read[a]
       \/ s.read[a] = NoMain /\ s.setup /\ (s.refMain = NoMain) = (s.refLocal = NoMain))

BundlesSettled(a) ==
  LET named == {b \in s.bundles: b.id = s.seen[a]} IN
  \/ named = {}
  \/ /\ \A b \in named: b.target = s.read[a]
     /\ (\E b \in named: b.prior # b.target) \/ Mutation = "trust-target"

ReadBundles(a) ==
  /\ s.pc[a] = "readBundles"
  /\ s' = Proceed(a, "rereadMarker", BundlesSettled(a) \/ Mutation = "ignore-bundle")

RereadMarker(a) ==
  /\ s.pc[a] = "rereadMarker"
  /\ s' = Proceed(a, "removeLock", s.lock = s.seen[a])

RemoveOrphanLock(a) ==
  /\ s.pc[a] = "removeLock"
  /\ LET id == s.lock IN
     s' = [Go(a, IF s.after[a] = "early" THEN "admission" ELSE s.after[a]) EXCEPT
             !.lock = NoApply, !.seen[a] = NoApply, !.read[a] = NoMain, !.after[a] = "idle",
             !.liveTaken = s.liveTaken \/ Alive(id),
             !.unsettled = s.unsettled \/ id \in (s.wrote \cup s.half \cup s.moved) \ s.recorded,
             !.abandoned = s.abandoned \/ id \in s.displaced,
             !.cleared = IF id \in s.recorded THEN "finished"
                         ELSE IF s.main = NoMain /\ id \in Ids /\ s.refMain = s.target[id] THEN "paired-again"
                         ELSE "untouched"]

(***************************************************************************
Schedule and properties.
***************************************************************************)

Step(a) ==
  \/ StartOperation(a) \/ StartWithoutJournal(a) \/ CheckLockTooEarly(a) \/ SettleAcknowledgement(a)
  \/ FinishSetup(a) \/ EndOperation(a) \/ BlockOnLock(a) \/ TakeLock(a) \/ PublishJournal(a)
  \/ PublishBundle(a) \/ WriteFirstFile(a) \/ FinishWrites(a) \/ MoveMainRef(a)
  \/ MoveLocalRef(a) \/ RecordState(a) \/ WriteAcknowledgement(a) \/ ArchivePreimages(a)
  \/ RemoveJournal(a) \/ ReleaseLock(a) \/ ResumeJournal(a)
  \/ ReadJournalAbsent(a) \/ ReadAcknowledgementAbsent(a) \/ ReadMarker(a)
  \/ ReadDisplacedAbsent(a) \/ ReadState(a) \/ ReadRefs(a) \/ ReadBundles(a)
  \/ RereadMarker(a) \/ RemoveOrphanLock(a)

Environment ==
  ReloadPlugin \/ KillApp \/ LoseJournal \/ InstallForeignMarker
  \/ \E a \in Actors: FailPreparation(a)

Next == (\E a \in Actors: Step(a)) \/ Environment \/ UNCHANGED s

Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(\E a \in Actors: Step(a))

TypeOK ==
  /\ s.slot \in Actors \cup {NoSlot} /\ s.crashes \in 0..MaxCrashes
  /\ s.lock \in Ids \cup {NoApply, Foreign} /\ s.journal \in Ids \cup {NoApply}
  /\ s.main \in Mains \cup {NoMain} /\ s.refMain \in Mains \cup {NoMain}
  /\ s.refLocal \in Mains \cup {NoMain}
  /\ s.wrote \subseteq Ids /\ s.half \subseteq Ids /\ s.displaced \subseteq Ids

\* The lock of a running apply, or of an owner nothing is known about, is never taken.
NoLiveLockTaken == ~s.liveTaken

\* At most one apply runs, and it holds the lock.
OneApplyRuns ==
  /\ Cardinality({a \in Actors: s.pc[a] \in Applying}) <= 1
  /\ \A a \in Actors: s.pc[a] \in Applying => s.lock = s.cur[a]

\* A cleared lock belonged to an apply that changed nothing, or that finished.
ClearedOnlySettled == ~s.unsettled

\* No pre-image is left without the lock that explains it.
NoPreimageAbandoned == ~s.abandoned

\* An operation settles the acknowledgement before a lock may fail it.
NeverBlockedByAcknowledgement == s.blockedBy # "acknowledgement"

Safety == /\ TypeOK /\ NoLiveLockTaken /\ OneApplyRuns /\ ClearedOnlySettled
          /\ NoPreimageAbandoned /\ NeverBlockedByAcknowledgement

NoUntouchedCleared == ~(s.cleared = "untouched" /\ s.completed # {})
NoPairedAgainCleared == ~(s.cleared = "paired-again" /\ s.completed # {})
NoFinishedCleared == ~(s.cleared = "finished" /\ s.lock = 2)
NoUnfinishedBlocked == ~(s.blockedBy = "evidence" /\ s.lock \in s.half /\ s.displaced = {})

\* Without storage loss only one orphan lock stays: that of a finished apply
\* whose target was the recorded main already.
Unprovable(id) ==
  LET named == {b \in s.bundles: b.id = id} IN named # {} /\ \A b \in named: b.prior = b.target
OrphanLock == Quiet /\ s.lock # NoApply /\ s.journal = NoApply /\ ~Unprovable(s.lock)
OrphanEventuallyCleared == OrphanLock ~> (s.lock # 1 \/ s.journal # NoApply)

\* A setup whose apply is recorded finishes, also with a lock that stays. The
\* server's main does not move in this model.
SetupEventuallyFinishes == SetupApplied ~> ~s.setup

CompanionActions == {
  "StartOperation",
  "ReloadPlugin",
  "StartWithoutJournal",
  "CheckLockTooEarly",
  "SettleAcknowledgement",
  "FinishSetup",
  "EndOperation",
  "BlockOnLock",
  "TakeLock",
  "FailPreparation",
  "PublishJournal",
  "PublishBundle",
  "WriteFirstFile",
  "FinishWrites",
  "MoveMainRef",
  "MoveLocalRef",
  "RecordState",
  "WriteAcknowledgement",
  "ArchivePreimages",
  "RemoveJournal",
  "ReleaseLock",
  "KillApp",
  "LoseJournal",
  "InstallForeignMarker",
  "ResumeJournal",
  "ReadJournalAbsent",
  "ReadAcknowledgementAbsent",
  "ReadMarker",
  "ReadDisplacedAbsent",
  "ReadState",
  "ReadRefs",
  "ReadBundles",
  "RereadMarker",
  "RemoveOrphanLock"
}

=============================================================================
