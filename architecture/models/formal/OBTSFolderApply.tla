---- MODULE OBTSFolderApply ----
EXTENDS Naturals, TLC

(***************************************************************************
FM002 focused directory-state companion, architecture revision 103. Refines
OBTS-SYNC-DIR-002 and OBTS-SAF-006. One device; the user creates and deletes
the empty folder d, also while an apply runs. Another device adds a note
under d, creates folder e, deletes folder f, which the user never touches,
replaces d: it deletes d (or an ancestor) and makes a folder at the same
path, so the target still lists d under a directory deletion of its own, and
deletes an empty ancestor of d, so the target's directory deletion covers d
and the target does not list it. The device's directory state is the
folders seen at the last observation (obs) and a pending local intent for d,
a delete (pendingDel) or a create (pendingCreate); a later intent for d
replaces an earlier one. Capture observes the disk and records the intents.
A proposal either carries the pending intent (ProposeWithIntent,
ProposeCreate) or leaves it for a later proposal (ProposeExplicitBase: a
stale cohort or rename pair whose captures do not cover d), so an apply may
receive a target whose explicit directories still list d while the deletion
is pending or not yet captured, or do not list d while its creation is
pending.

An apply plans (ApplyPlan: the target t, the pre-apply presence of d and the
plan-time list of folders the user removed are durable in the journal),
removes d itself when the target's directory deletion covers it
(ApplyRemoveOwn), writes the target (ApplyWrite) and finishes with the
directory reconciliation (ApplyFinish), which resets the observation to the
disk: an expected folder that is absent, and a folder with a pending create
intent that the last observation saw and that is absent now, become a
pending delete intent, unless the apply may have removed that folder itself
(present before the apply, under a directory deletion of the apply). Such a
create intent is held (heldCreate): it counts as the user's kept creation,
also when the user removed the folder during the apply or makes and removes
it again before the next observation, because neither the journal nor the
disk shows who removed it; a folder the server then lists from a held
creation is the user's (serverHeldCreate). A crash after the write restarts
the apply from its journal (ApplyRestart), which repeats the removal and
the write. Rule selects the rule:
"current" is OBTS-SYNC-DIR-002 at revision 103; "materialize-all" creates
every explicit target directory, as before revision 97; "plan-only" decides
only at planning, as at revisions 97 and 98; "ignore-own-removal" treats
every pre-apply folder absent at the write as the user's deletion, including
one the apply removed itself; "keep-stale-create" leaves every pending
create intent pending, as before revision 103; "drop-own-removed-create"
turns it into a delete intent also when the apply may have removed the
folder itself. Booleans abstract paths, identities, generations and the
server's directory classification.
***************************************************************************)
CONSTANTS Rule
ASSUME Rule \in {"current", "materialize-all", "plan-only", "ignore-own-removal",
                 "keep-stale-create", "drop-own-removed-create"}

VARIABLE s
vars == <<s>>

Init == s = [
  serverD |-> TRUE, serverNote |-> FALSE, serverE |-> FALSE, serverF |-> TRUE,
  serverReplaceD |-> FALSE, serverDeleteAncestor |-> FALSE,
  localD |-> TRUE, localNote |-> FALSE, localE |-> FALSE, localF |-> TRUE,
  obs |-> [d |-> TRUE, e |-> FALSE, f |-> TRUE],
  pendingDel |-> FALSE, pendingCreate |-> FALSE,
  userDeleted |-> FALSE, userMade |-> FALSE,
  phase |-> "idle",
  t |-> [d |-> TRUE, note |-> FALSE, e |-> FALSE, f |-> TRUE, replaceD |-> FALSE,
         deleteAncestor |-> FALSE, heldCreate |-> FALSE],
  preD |-> TRUE, planKeepD |-> FALSE, planKeepE |-> FALSE,
  applied |-> FALSE, snap |-> [e |-> FALSE, f |-> TRUE, note |-> FALSE],
  kept |-> FALSE, keptDuringApply |-> FALSE,
  heldCreate |-> FALSE, serverHeldCreate |-> FALSE,
  staleCreateDecided |-> FALSE, createLost |-> FALSE]

\* The user removes the empty folder d, before or while an apply runs. Only
\* an empty folder can be removed.
\* userMade: the user made d and has not removed it since.
UserDeleteFolder ==
  /\ s.localD /\ ~s.localNote
  /\ s' = [s EXCEPT !.localD = FALSE, !.userDeleted = TRUE, !.userMade = FALSE]
UserCreateFolder ==
  /\ ~s.localD
  /\ s' = [s EXCEPT !.localD = TRUE, !.userDeleted = FALSE, !.userMade = TRUE]
\* Reconcile: a recorded folder that is gone becomes a pending delete intent,
\* which replaces a pending create intent; a folder that is present and was
\* not recorded becomes a pending create intent, which replaces a pending
\* delete intent (delete-then-create). Neither the observation nor the disk
\* shows d: a pending create intent is left as it is.
Capture ==
  /\ s.phase = "idle"
  /\ s' = [s EXCEPT !.pendingDel = ~s.localD /\ (s.pendingDel \/ s.obs.d),
                    !.pendingCreate = IF s.localD THEN s.pendingCreate \/ ~s.obs.d
                                      ELSE s.pendingCreate /\ ~s.obs.d,
                    !.heldCreate = s.heldCreate /\ ~s.localD,
                    !.obs = [d |-> s.localD, e |-> s.localE, f |-> s.localF]]
\* The server decides the deletion: it removes d, or a note another device
\* placed in d turns it into a protected conflict that keeps d canonical.
ProposeWithIntent ==
  /\ s.phase = "idle" /\ s.pendingDel
  /\ s' = [s EXCEPT !.serverD = s.serverNote, !.pendingDel = FALSE, !.userDeleted = FALSE,
                    !.serverHeldCreate = FALSE]
\* The server decides the creation: it lists d.
ProposeCreate ==
  /\ s.phase = "idle" /\ s.pendingCreate
  /\ s' = [s EXCEPT !.serverD = TRUE, !.pendingCreate = FALSE, !.userMade = FALSE,
                    !.heldCreate = FALSE, !.serverHeldCreate = s.heldCreate]
\* A proposal with an explicit base whose captures do not cover d: the intent
\* stays pending and the target of its accepted commit still lists d (a
\* pending deletion) or does not list it (a pending creation).
ProposeExplicitBase == UNCHANGED vars /\ s.phase = "idle" /\ (s.pendingDel \/ s.pendingCreate)
OtherAddsNote == /\ ~s.serverNote /\ s' = [s EXCEPT !.serverNote = TRUE, !.serverD = TRUE]
OtherCreatesFolder == /\ ~s.serverE /\ s' = [s EXCEPT !.serverE = TRUE]
OtherDeletesFolder == /\ s.serverF /\ s' = [s EXCEPT !.serverF = FALSE]
\* Another device deletes d (or an ancestor) and makes a folder at d again.
OtherReplacesFolder == /\ s.serverD /\ ~s.serverReplaceD /\ s' = [s EXCEPT !.serverReplaceD = TRUE]
\* Another device deletes an empty ancestor of d: the target's directory
\* deletion covers d and the target does not list d.
OtherDeletesAncestor ==
  /\ ~s.serverNote /\ ~s.serverDeleteAncestor
  /\ s' = [s EXCEPT !.serverDeleteAncestor = TRUE, !.serverD = FALSE, !.serverHeldCreate = FALSE]

\* OBTS-SYNC-DIR-002 at planning: an explicit target directory that is absent
\* before the apply and that the device's own directory state shows the user
\* removed.
UserRemoved(local, observed, pending) == ~local /\ (pending \/ observed) /\ Rule # "materialize-all"
ApplyPlan ==
  /\ s.phase = "idle"
  /\ s' = [s EXCEPT !.phase = "planned",
       !.t = [d |-> s.serverD, note |-> s.serverNote, e |-> s.serverE, f |-> s.serverF,
              replaceD |-> s.serverReplaceD, deleteAncestor |-> s.serverDeleteAncestor,
              heldCreate |-> s.serverHeldCreate],
       !.serverReplaceD = FALSE, !.serverDeleteAncestor = FALSE,
       !.preD = s.localD,
       !.planKeepD = UserRemoved(s.localD, s.obs.d, s.pendingDel),
       !.planKeepE = UserRemoved(s.localE, s.obs.e, FALSE)]
\* A directory deletion of the apply covers d.
OwnDeletionCoversD == s.t.replaceD \/ s.t.deleteAncestor
\* The target's directory deletion covers d: the apply removes the pre-apply
\* empty folder itself, before it creates the target's folder at d again
\* when the target lists d.
ApplyRemoveOwn ==
  /\ s.phase = "planned" /\ OwnDeletionCoversD /\ s.preD /\ s.localD /\ ~s.localNote
  /\ s' = [s EXCEPT !.localD = FALSE]
\* OBTS-SYNC-DIR-002 at the directory step: a target folder present before the
\* apply and absent now was removed by the user during the apply, unless a
\* directory deletion of the same apply covers it.
RemovedDuringApply ==
  /\ Rule \in {"current", "ignore-own-removal", "keep-stale-create", "drop-own-removed-create"}
  /\ s.preD /\ ~s.localD
  /\ (Rule = "ignore-own-removal" \/ ~OwnDeletionCoversD)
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
          \* A folder the target lists under a directory deletion of its own is
          \* another device's new folder; one whose creation the device held is
          \* the user's kept creation.
          !.userDeleted = s.userDeleted /\ ~((OwnDeletionCoversD \/ s.t.heldCreate) /\ ~s.localD /\ d2),
          !.applied = TRUE, !.snap = [e |-> s.t.e, f |-> s.t.f, note |-> s.t.note],
          !.kept = s.kept \/ (s.t.d /\ ~s.t.note /\ s.planKeepD),
          !.keptDuringApply = s.keptDuringApply \/
            (s.t.d /\ ~s.t.note /\ ~s.planKeepD /\ RemovedDuringApply)]
\* A crash after the write: the restart repeats the apply from its journal.
ApplyRestart == /\ s.phase = "written" /\ s' = [s EXCEPT !.phase = "planned"]
\* The apply may have removed d itself: d was present before the apply and a
\* directory deletion of the apply covers it.
OwnRemovalPossible == s.preD /\ OwnDeletionCoversD
\* OBTS-SYNC-DIR-002 at the reconciliation after the apply, which resets the
\* observation to the disk: a folder with a pending create intent that the
\* last observation saw and that is absent now was removed by the user,
\* unless the apply may have removed it itself.
StaleCreate ==
  /\ Rule # "keep-stale-create"
  /\ s.pendingCreate /\ s.obs.d /\ ~s.localD
  /\ (Rule = "drop-own-removed-create" \/ ~OwnRemovalPossible)
\* Reconciliation after the apply: an expected folder that is absent, and a
\* stale create intent, are local work: a pending delete intent, which
\* replaces the create intent. A create intent the reconciliation keeps for
\* an absent folder the apply may have removed is held: it counts as the
\* user's kept creation, even when the user removed the folder during the
\* apply (after a crash its absence no longer shows who removed it) or makes
\* and removes it again before the next observation.
ApplyFinish ==
  /\ s.phase = "written"
  /\ LET del == s.pendingDel \/ (~s.localD /\ s.t.d) \/ StaleCreate
     IN s' = [s EXCEPT !.phase = "idle",
          !.pendingDel = del,
          !.pendingCreate = s.pendingCreate /\ ~del,
          !.obs = [d |-> s.localD, e |-> s.localE, f |-> s.localF],
          !.heldCreate = (s.heldCreate \/ (s.pendingCreate /\ OwnRemovalPossible)) /\ ~del /\ ~s.localD,
          !.staleCreateDecided = s.staleCreateDecided \/ (StaleCreate /\ ~s.t.d),
          !.createLost = s.createLost \/ (s.pendingCreate /\ del /\ s.userMade)]

Next == UserDeleteFolder \/ UserCreateFolder \/ Capture \/ ProposeWithIntent \/ ProposeCreate
  \/ ProposeExplicitBase
  \/ OtherAddsNote \/ OtherCreatesFolder \/ OtherDeletesFolder \/ OtherReplacesFolder
  \/ OtherDeletesAncestor
  \/ ApplyPlan \/ ApplyRemoveOwn \/ ApplyWrite \/ ApplyRestart \/ ApplyFinish
Spec == Init /\ [][Next]_vars

TypeOK == s.pendingDel \in BOOLEAN /\ s.pendingCreate \in BOOLEAN /\ ~(s.pendingDel /\ s.pendingCreate)
  /\ s.userDeleted \in BOOLEAN /\ s.userMade \in BOOLEAN /\ s.localD \in BOOLEAN
  /\ s.phase \in {"idle", "planned", "written"}
\* A folder the user deleted is not visible again before the server decided
\* the deletion, unless another device's note now lives in it.
UserFolderDeletionKept == s.userDeleted /\ ~s.localNote => ~s.localD
\* The deletion is never forgotten while the server lists d as an empty folder:
\* it is pending, still observable against the recorded directory state, or
\* the running apply's reconciliation will record it.
UserFolderDeletionRecorded == s.userDeleted /\ ~s.localD /\ s.serverD /\ ~s.serverNote =>
  s.pendingDel \/ s.obs.d \/ (s.phase # "idle" /\ s.t.d) \/ s.serverHeldCreate
\* The apply never mistakes its own removal for the user's: once it wrote, a
\* folder the target lists and the user did not delete is present.
TargetFolderPresent == s.phase = "written" /\ s.t.d /\ ~s.userDeleted => s.localD
\* Folders the user never touched follow the last applied target.
ForeignFolderChangesApplied == s.applied => s.localE = s.snap.e /\ s.localF = s.snap.f
\* Another device's note is never dropped with a folder the user deleted.
ForeignNoteKept == s.applied /\ s.snap.note => s.localNote
\* A pending create intent describes a folder that is present, whose removal
\* the recorded observation still shows, or that the user made and only the
\* apply's own directory deletion removed.
CreateIntentDescribesFolder == s.pendingCreate => s.localD \/ s.obs.d \/ s.userMade \/ s.heldCreate
\* The reconciliation never turns the creation of a folder the user made and
\* did not remove into a deletion: it stays pending for the server to decide.
UserCreationKept == ~s.createLost
\* Reachability witnesses: an apply whose target lists d leaves the deletion,
\* made before planning (NoKeptDeletion) or while the apply ran
\* (NoDeletionKeptDuringApply); the reconciliation after an apply whose target
\* does not list d turns the stale create intent into a deletion
\* (NoStaleCreateDecided).
NoKeptDeletion == ~s.kept
NoDeletionKeptDuringApply == ~s.keptDuringApply
NoStaleCreateDecided == ~s.staleCreateDecided

CompanionActions == {
  "UserDeleteFolder",
  "UserCreateFolder",
  "Capture",
  "ProposeWithIntent",
  "ProposeCreate",
  "ProposeExplicitBase",
  "OtherAddsNote",
  "OtherCreatesFolder",
  "OtherDeletesFolder",
  "OtherReplacesFolder",
  "OtherDeletesAncestor",
  "ApplyPlan",
  "ApplyRemoveOwn",
  "ApplyWrite",
  "ApplyRestart",
  "ApplyFinish"
}
=============================================================================
