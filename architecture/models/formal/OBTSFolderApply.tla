---- MODULE OBTSFolderApply ----
EXTENDS Naturals, TLC

(***************************************************************************
FM002 focused directory-state companion, architecture revision 100. Refines
OBTS-SYNC-DIR-002 and OBTS-SAF-006. One device; the user creates and deletes
the empty folder d, also while an apply runs. Another device adds a note
under d, creates folder e, deletes folder f, which the user never touches,
and replaces d: it deletes d (or an ancestor) and makes a folder at the same
path, so the target still lists d under a directory deletion of its own. The
device's directory state is the folders seen at the last observation (obs)
and a pending local delete intent for d (pendingDel). Capture observes the
disk and records the delete intent. A proposal either carries the pending
intent (ProposeWithIntent) or leaves it for a later proposal
(ProposeExplicitBase: a stale cohort or rename pair whose captures do not
cover d), so an apply may receive a target whose explicit directories still
list d while the deletion is pending or not yet captured.

An apply plans (ApplyPlan: the target t, the pre-apply presence of d and the
plan-time list of folders the user removed are durable in the journal),
removes d itself when the target's directory deletion covers it
(ApplyRemoveOwn), writes the target (ApplyWrite) and finishes with the
directory reconciliation (ApplyFinish): an expected folder that is absent
becomes a pending delete intent. A crash after the write restarts the apply
from its journal (ApplyRestart), which repeats the removal and the write.
Rule selects the materialization rule: "current" is OBTS-SYNC-DIR-002 at
revision 100; "materialize-all" creates every explicit target directory, as
before revision 97; "plan-only" decides only at planning, as at revisions 97
and 98; "ignore-own-removal" treats every pre-apply folder absent at the
write as the user's deletion, including one the apply removed itself.
Booleans abstract paths, identities and generations.
***************************************************************************)
CONSTANTS Rule
ASSUME Rule \in {"current", "materialize-all", "plan-only", "ignore-own-removal"}

VARIABLE s
vars == <<s>>

Init == s = [
  serverD |-> TRUE, serverNote |-> FALSE, serverE |-> FALSE, serverF |-> TRUE,
  serverReplaceD |-> FALSE,
  localD |-> TRUE, localNote |-> FALSE, localE |-> FALSE, localF |-> TRUE,
  obs |-> [d |-> TRUE, e |-> FALSE, f |-> TRUE],
  pendingDel |-> FALSE, userDeleted |-> FALSE,
  phase |-> "idle",
  t |-> [d |-> TRUE, note |-> FALSE, e |-> FALSE, f |-> TRUE, replaceD |-> FALSE],
  preD |-> TRUE, planKeepD |-> FALSE, planKeepE |-> FALSE,
  applied |-> FALSE, snap |-> [e |-> FALSE, f |-> TRUE, note |-> FALSE],
  kept |-> FALSE, keptDuringApply |-> FALSE]

\* The user removes the empty folder d, before or while an apply runs. Only
\* an empty folder can be removed.
UserDeleteFolder ==
  /\ s.localD /\ ~s.localNote
  /\ s' = [s EXCEPT !.localD = FALSE, !.userDeleted = TRUE]
UserCreateFolder ==
  /\ ~s.localD
  /\ s' = [s EXCEPT !.localD = TRUE, !.userDeleted = FALSE]
\* Reconcile: a recorded folder that is gone becomes a pending delete intent;
\* a folder present again cancels it (delete-then-create).
Capture ==
  /\ s.phase = "idle"
  /\ s' = [s EXCEPT !.pendingDel = ~s.localD /\ (s.pendingDel \/ s.obs.d),
                    !.obs = [d |-> s.localD, e |-> s.localE, f |-> s.localF]]
\* The server decides the deletion: it removes d, or a note another device
\* placed in d turns it into a protected conflict that keeps d canonical.
ProposeWithIntent ==
  /\ s.phase = "idle" /\ s.pendingDel
  /\ s' = [s EXCEPT !.serverD = s.serverNote, !.pendingDel = FALSE, !.userDeleted = FALSE]
\* A proposal with an explicit base whose captures do not cover d: the intent
\* stays pending and the target of its accepted commit still lists d.
ProposeExplicitBase == UNCHANGED vars /\ s.phase = "idle" /\ s.pendingDel
OtherAddsNote == /\ ~s.serverNote /\ s' = [s EXCEPT !.serverNote = TRUE, !.serverD = TRUE]
OtherCreatesFolder == /\ ~s.serverE /\ s' = [s EXCEPT !.serverE = TRUE]
OtherDeletesFolder == /\ s.serverF /\ s' = [s EXCEPT !.serverF = FALSE]
\* Another device deletes d (or an ancestor) and makes a folder at d again.
OtherReplacesFolder == /\ s.serverD /\ ~s.serverReplaceD /\ s' = [s EXCEPT !.serverReplaceD = TRUE]

\* OBTS-SYNC-DIR-002 at planning: an explicit target directory that is absent
\* before the apply and that the device's own directory state shows the user
\* removed.
UserRemoved(local, observed, pending) == ~local /\ (pending \/ observed) /\ Rule # "materialize-all"
ApplyPlan ==
  /\ s.phase = "idle"
  /\ s' = [s EXCEPT !.phase = "planned",
       !.t = [d |-> s.serverD, note |-> s.serverNote, e |-> s.serverE, f |-> s.serverF,
              replaceD |-> s.serverReplaceD],
       !.serverReplaceD = FALSE,
       !.preD = s.localD,
       !.planKeepD = UserRemoved(s.localD, s.obs.d, s.pendingDel),
       !.planKeepE = UserRemoved(s.localE, s.obs.e, FALSE)]
\* The target's directory deletion covers d: the apply removes the pre-apply
\* empty folder itself before it creates the target's folder at d again.
ApplyRemoveOwn ==
  /\ s.phase = "planned" /\ s.t.replaceD /\ s.preD /\ s.localD /\ ~s.localNote
  /\ s' = [s EXCEPT !.localD = FALSE]
\* OBTS-SYNC-DIR-002 at the directory step: a target folder present before the
\* apply and absent now was removed by the user during the apply, unless a
\* directory deletion of the same apply covers it.
RemovedDuringApply ==
  /\ Rule \in {"current", "ignore-own-removal"}
  /\ s.preD /\ ~s.localD
  /\ (Rule = "ignore-own-removal" \/ ~s.t.replaceD)
ApplyWrite ==
  /\ s.phase = "planned"
  /\ LET keepD == s.planKeepD \/ RemovedDuringApply
         \* A note's parent folder is always written with the note.
         d2 == s.localD \/ s.t.note \/ (s.t.d /\ ~keepD)
         e2 == s.localE \/ (s.t.e /\ ~s.planKeepE)
         \* OBTS-SAF-006: f is empty and untouched, so the remote deletion removes it.
         f2 == s.localF /\ s.t.f
     IN s' = [s EXCEPT !.phase = "written", !.localD = d2, !.localNote = s.t.note,
          !.localE = e2, !.localF = f2,
          \* A folder the target replaced is another device's new folder.
          !.userDeleted = s.userDeleted /\ ~(s.t.replaceD /\ ~s.localD /\ d2),
          !.applied = TRUE, !.snap = [e |-> s.t.e, f |-> s.t.f, note |-> s.t.note],
          !.kept = s.kept \/ (s.t.d /\ ~s.t.note /\ s.planKeepD),
          !.keptDuringApply = s.keptDuringApply \/
            (s.t.d /\ ~s.t.note /\ ~s.planKeepD /\ RemovedDuringApply)]
\* A crash after the write: the restart repeats the apply from its journal.
ApplyRestart == /\ s.phase = "written" /\ s' = [s EXCEPT !.phase = "planned"]
\* Reconciliation after the apply: an expected folder that is absent is local work.
ApplyFinish ==
  /\ s.phase = "written"
  /\ s' = [s EXCEPT !.phase = "idle",
       !.pendingDel = s.pendingDel \/ (~s.localD /\ s.t.d),
       !.obs = [d |-> s.localD, e |-> s.localE, f |-> s.localF]]

Next == UserDeleteFolder \/ UserCreateFolder \/ Capture \/ ProposeWithIntent \/ ProposeExplicitBase
  \/ OtherAddsNote \/ OtherCreatesFolder \/ OtherDeletesFolder \/ OtherReplacesFolder
  \/ ApplyPlan \/ ApplyRemoveOwn \/ ApplyWrite \/ ApplyRestart \/ ApplyFinish
Spec == Init /\ [][Next]_vars

TypeOK == s.pendingDel \in BOOLEAN /\ s.userDeleted \in BOOLEAN /\ s.localD \in BOOLEAN
  /\ s.phase \in {"idle", "planned", "written"}
\* A folder the user deleted is not visible again before the server decided
\* the deletion, unless another device's note now lives in it.
UserFolderDeletionKept == s.userDeleted /\ ~s.localNote => ~s.localD
\* The deletion is never forgotten while the server lists d as an empty folder:
\* it is pending, still observable against the recorded directory state, or
\* the running apply's reconciliation will record it.
UserFolderDeletionRecorded == s.userDeleted /\ ~s.localD /\ s.serverD /\ ~s.serverNote =>
  s.pendingDel \/ s.obs.d \/ (s.phase # "idle" /\ s.t.d)
\* The apply never mistakes its own removal for the user's: once it wrote, a
\* folder the target lists and the user did not delete is present.
TargetFolderPresent == s.phase = "written" /\ s.t.d /\ ~s.userDeleted => s.localD
\* Folders the user never touched follow the last applied target.
ForeignFolderChangesApplied == s.applied => s.localE = s.snap.e /\ s.localF = s.snap.f
\* Another device's note is never dropped with a folder the user deleted.
ForeignNoteKept == s.applied /\ s.snap.note => s.localNote
\* Reachability witnesses: an apply whose target lists d leaves the deletion,
\* made before planning (NoKeptDeletion) or while the apply ran
\* (NoDeletionKeptDuringApply).
NoKeptDeletion == ~s.kept
NoDeletionKeptDuringApply == ~s.keptDuringApply

CompanionActions == {
  "UserDeleteFolder",
  "UserCreateFolder",
  "Capture",
  "ProposeWithIntent",
  "ProposeExplicitBase",
  "OtherAddsNote",
  "OtherCreatesFolder",
  "OtherDeletesFolder",
  "OtherReplacesFolder",
  "ApplyPlan",
  "ApplyRemoveOwn",
  "ApplyWrite",
  "ApplyRestart",
  "ApplyFinish"
}
=============================================================================
