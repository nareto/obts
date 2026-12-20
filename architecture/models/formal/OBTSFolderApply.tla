---- MODULE OBTSFolderApply ----
EXTENDS Naturals, TLC

(***************************************************************************
FM002 focused directory-state companion, architecture revision 97. Refines
OBTS-SYNC-DIR-002 and OBTS-SAF-006. One device; the user creates and deletes
the empty folder d. Another device adds a note under d, creates folder e and
deletes folder f, which the user never touches. The device's directory state
is the folders seen at the last observation (obs) and a pending local delete
intent for d (pendingDel). Capture observes the disk and records the delete
intent. A proposal either carries the pending intent (ProposeWithIntent) or
leaves it for a later proposal (ProposeExplicitBase: a stale cohort or rename
pair whose captures do not cover d), so an apply may receive a target whose
explicit directories still list d while the deletion is pending or not yet
captured. Apply materializes the target and then reconciles directory state:
an expected folder that is absent becomes a pending delete intent.
MaterializeAll models the rule before revision 97: every explicit target
directory is created. Booleans abstract paths, identities and generations.
***************************************************************************)
CONSTANTS MaterializeAll
ASSUME MaterializeAll \in BOOLEAN

VARIABLE s
vars == <<s>>

Init == s = [
  serverD |-> TRUE, serverNote |-> FALSE, serverE |-> FALSE, serverF |-> TRUE,
  localD |-> TRUE, localNote |-> FALSE, localE |-> FALSE, localF |-> TRUE,
  obs |-> [d |-> TRUE, e |-> FALSE, f |-> TRUE],
  pendingDel |-> FALSE, userDeleted |-> FALSE,
  applied |-> FALSE, snap |-> [e |-> FALSE, f |-> TRUE, note |-> FALSE],
  kept |-> FALSE]

\* The user removes the empty folder d. Only an empty folder can be removed.
UserDeleteFolder ==
  /\ s.localD /\ ~s.localNote
  /\ s' = [s EXCEPT !.localD = FALSE, !.userDeleted = TRUE]
UserCreateFolder ==
  /\ ~s.localD
  /\ s' = [s EXCEPT !.localD = TRUE, !.userDeleted = FALSE]
\* Reconcile: a recorded folder that is gone becomes a pending delete intent;
\* a folder present again cancels it (delete-then-create).
Capture ==
  /\ s' = [s EXCEPT !.pendingDel = ~s.localD /\ (s.pendingDel \/ s.obs.d),
                    !.obs = [d |-> s.localD, e |-> s.localE, f |-> s.localF]]
\* The server decides the deletion: it removes d, or a note another device
\* placed in d turns it into a protected conflict that keeps d canonical.
ProposeWithIntent ==
  /\ s.pendingDel
  /\ s' = [s EXCEPT !.serverD = s.serverNote, !.pendingDel = FALSE, !.userDeleted = FALSE]
\* A proposal with an explicit base whose captures do not cover d: the intent
\* stays pending and the target of its accepted commit still lists d.
ProposeExplicitBase == UNCHANGED vars /\ s.pendingDel
OtherAddsNote == /\ ~s.serverNote /\ s' = [s EXCEPT !.serverNote = TRUE, !.serverD = TRUE]
OtherCreatesFolder == /\ ~s.serverE /\ s' = [s EXCEPT !.serverE = TRUE]
OtherDeletesFolder == /\ s.serverF /\ s' = [s EXCEPT !.serverF = FALSE]

\* OBTS-SYNC-DIR-002: an explicit target directory that is absent before the
\* apply and that the device's own directory state shows the user removed.
UserRemoved(local, observed, pending) == ~local /\ (pending \/ observed) /\ ~MaterializeAll
Apply ==
  LET keepD == UserRemoved(s.localD, s.obs.d, s.pendingDel)
      keepE == UserRemoved(s.localE, s.obs.e, FALSE)
      \* A note's parent folder is always written with the note.
      d2 == s.localD \/ s.serverNote \/ (s.serverD /\ ~keepD)
      e2 == s.localE \/ (s.serverE /\ ~keepE)
      \* OBTS-SAF-006: f is empty and untouched, so the remote deletion removes it.
      f2 == s.localF /\ s.serverF
  IN s' = [s EXCEPT !.localD = d2, !.localNote = s.serverNote, !.localE = e2, !.localF = f2,
       \* Reconciliation after the apply: an expected folder that is absent is local work.
       !.pendingDel = s.pendingDel \/ (~d2 /\ s.serverD),
       !.obs = [d |-> d2, e |-> e2, f |-> f2],
       !.applied = TRUE, !.snap = [e |-> s.serverE, f |-> s.serverF, note |-> s.serverNote],
       !.kept = s.kept \/ (s.serverD /\ ~s.serverNote /\ keepD)]

Next == UserDeleteFolder \/ UserCreateFolder \/ Capture \/ ProposeWithIntent \/ ProposeExplicitBase
  \/ OtherAddsNote \/ OtherCreatesFolder \/ OtherDeletesFolder \/ Apply
Spec == Init /\ [][Next]_vars

TypeOK == s.pendingDel \in BOOLEAN /\ s.userDeleted \in BOOLEAN /\ s.localD \in BOOLEAN
\* A folder the user deleted is not visible again before the server decided
\* the deletion, unless another device's note now lives in it.
UserFolderDeletionKept == s.userDeleted /\ ~s.localNote => ~s.localD
\* The deletion is never forgotten while the server lists d as an empty folder:
\* it is pending or still observable against the recorded directory state.
UserFolderDeletionRecorded == s.userDeleted /\ ~s.localD /\ s.serverD /\ ~s.serverNote => s.pendingDel \/ s.obs.d
\* Folders the user never touched follow the last applied target.
ForeignFolderChangesApplied == s.applied => s.localE = s.snap.e /\ s.localF = s.snap.f
\* Another device's note is never dropped with a folder the user deleted.
ForeignNoteKept == s.applied /\ s.snap.note => s.localNote
\* Reachability witness: an apply whose target lists d leaves the deletion.
NoKeptDeletion == ~s.kept

CompanionActions == {
  "UserDeleteFolder",
  "UserCreateFolder",
  "Capture",
  "ProposeWithIntent",
  "ProposeExplicitBase",
  "OtherAddsNote",
  "OtherCreatesFolder",
  "OtherDeletesFolder",
  "Apply"
}
=============================================================================
