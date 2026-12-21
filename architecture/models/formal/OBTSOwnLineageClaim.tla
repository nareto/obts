---- MODULE OBTSOwnLineageClaim ----
EXTENDS Naturals, Sequences, FiniteSets, TLC

(***************************************************************************
OBTS-FM-001 own-lineage base claim companion, architecture revision 105.
Refines OBTS-SYNC-OWN-001, OBTS-SYNC-STALE-001, OBTS-SYNC-RENAME-001,
OBTS-SYNC-ACK-001, OBTS-PER-STALE-001 and OBTS-PER-OWN-001.

One client decision, ClaimMode = "ownlineage": the client first picks a base
B as the stale-provenance records do ("adversarial": any entry no newer than
the true origin of the bytes), then replaces B by local_main (d.known) when
  (a) own lineage: every main entry in (B, d.known] that changes p is an
      integration of d's own upload (LineageMode "authored": any entry d's
      upload produced, resolutions included; "unchanged": an ff or merge entry
      whose p content equals the uploaded bytes), and
  (b) no write doubt, read through RecordLife (below). The accepted rule is
      RecordLife = "horizoncap": no live horizon of a plugin write on p
      (d.wrec), and every own upload in (B, d.known] that changes p was
      captured on a parent that contains the last plugin write into p
      (d.wtgt, the durable last-write record) while no such horizon was live
      (sClean, the capture record).
d.wrec is the horizon of a plugin write into p. An OBTS write sets it
(RecordLost: a crash between the write and its record may leave it unset,
together with the last-write record). RecordLife says when it ends:
"never"; "any" (a horizon may elapse at any time); "accept" (an own upload
accepted unchanged ends it); "accept_nostale" (same, but only when no editor
buffer is stale and nothing re-based p since capture); "horizon" (today's
horizon: it elapses only when no editor holds pre-write bytes, and a lost
record also reloads the editor); "lastwrite" (no horizon, only the
last-write record); "horizonlw" ("horizon" plus the last-write record);
"horizonob" ("horizon" whose elapse over a file that differs from local_main
leaves an obligation with the doubt); "horizoncap" (the accepted rule).

CatchupM0: an apply that writes p with a target lacking the device's
integrated upload (a catch-up pass whose target lacks P) caps every later
base claim on p at the base the bytes had before the first such write (the
catch-up's M0), until an upload claiming a base no newer than that cap is
integrated. This is OBTS-SYNC-ACK-001's catch-up obligation.

ClaimMovesHeld: when the decision claims T, the records that held B on p
move to T in the same step (d.floor = T), so the next proposal's base is T
or newer while nothing re-bases p; an OBTS write into p or a save from a
stale editor buffer records a new base and clears the floor. Proposals that
use the floor count as decided by the rule (P.ruled), so NoSilentLossByRule
covers them.

AckDefer: the apply clean check of OBTS-SYNC-ACK-001 and the keep_server
rule: while an own upload is outstanding (unsettled, in conflict, or
integrated and not yet applied), the file is unedited only if it equals the
uploaded bytes, even after an intermediate apply or a rebuild moved
local_main off the upload's parent, as long as the path still derives from
those bytes: no OBTS write to p since the capture (d.owrite). After such a
write (a catch-up pass that wrote an older target), the written entry
(local_main) is the reference again. RebuildMode "keep" (or "keep_bytes") is
the rebuild that writes no path of a queued upload.

The base model (an exact-base study) follows. One path p whose content is a
set of tokens. `main`
is the first-parent chain of the server; an entry holds its content, kind
(initial, ff, merge, resolution, restore) and the device commit content it
integrated (restore sources).

Server: only today's (legacy) three-way decision from the claimed base B:
main-side change is B -> M, the device change is judged against B, and when
both sides changed the server may conflict or merge (token-wise three-way
merge). There is no own-lineage rule.

Device d adds its own tokens and deletes any token it sees on purpose
(DDeletes). Device a builds on main's head and fast-forwards: it adds its own
tokens or (ARemoves, once) deletes a token on purpose. The owner resolves
conflicts and restores p from history.

The client's base claim is the design under test (ClaimMode):
  "adversarial": any entry no newer than the true origin of the bytes:
                 today's behavior, where doubt makes the client claim an
                 older base. (With add-only tokens, as in OBTSOwnLineage,
                 this is "any older base whose content the bytes contain";
                 with deletions that wording would forbid every deletion.)
  "exact":       the tracked base `d.base`, the main entry the disk bytes
                 derive from by local edits:
                 - an apply (or rebuild) that writes p sets it to the entry written;
                 - an apply that defers leaves it unchanged;
                 - a save from a stale editor buffer sets it to the buffer's base;
                 - when the client learns that its own upload was integrated by
                   an entry whose content equals the uploaded bytes ("accepted
                   unchanged"), it moves to that entry, unless the path was
                   re-based since the capture. MoveGuard says what re-bases:
                   "obts_write": only an OBTS write (apply, rebuild) since the
                                 capture (the rule as first stated);
                   "any_rebase": an OBTS write or a stale-buffer save.

Client mechanisms behind constants: StaleBuffer (an OBTS write may leave the
open editor holding the old bytes and their base; the next user edit saves
that buffer over the disk), SecondWriter (another local program edits the
disk while the buffer is stale), RetainedTarget (while d's upload is in
conflict, d may apply a retained older pull target), RebuildMode ("off",
"overwrite": rebuild from main overwrites p while an upload is queued;
"keep": rebuild leaves p alone, bytes and local_head;
"keep_bytes": rebuild keeps p's bytes but resets local_main to main's head,
a naive "keep" shown as a trap).

Apply: no apply while an upload is unsettled; an apply writes p only when
the target differs from the bytes and the disk is clean. ApplyClean says
what "clean" compares with:
  "local_main" (today): local_head's bytes, i.e. the captured bytes while
               local_head is the captured commit, else local_main's entry;
  "tracked_base" (exact mode only): the entry of the tracked base, or the
               captured bytes when the target contains their integration.

Ghosts: `seen` (every token ever on d's disk or editor), `deleted` (tokens d
deleted on purpose and not shown in its editor since). A proposal snapshots both.
`g.last` is the verdict of the latest step, `g.ev` names the mechanism event
of the latest step (reachability witnesses).

Out of scope: other paths, renames and tags (a rename takes the note's own
base, i.e. it is a capture with the same base), crash/restart as a step
(RecordLost stands for a crash between a write and its records), retries,
real text merge, Git object identity beyond chain indices, liveness. The
client learns its upload's outcome at its next apply, so the pointer move
and the apply's write decision happen in that step.
***************************************************************************)
CONSTANTS DTokens, ATokens, MaxMain, MaxRestores,
          ClaimMode, MoveGuard, ApplyClean, RebuildMode,
          DDeletes, AChangesP, ARemoves, Resolutions,
          RetainedTarget, StaleBuffer, SecondWriter,
          LineageMode, RecordLife, RecordLost, AckDefer, CatchupM0, ClaimMovesHeld

VARIABLES main, d, g
vars == <<main, d, g>>

None == "none"
Exact == ClaimMode = "exact"
\* In adversarial mode d.base is a ghost: the true origin of the bytes, tracked
\* with the repaired rule (a stale-buffer save always re-bases).
StaleSaveRebases == ~Exact \/ MoveGuard = "any_rebase"

Tip == Len(main)
Content(i) == main[i].content
Entry(content, kind, dev, sContent, sParent) ==
  [content |-> content, kind |-> kind, sDev |-> dev, sContent |-> sContent, sParent |-> sParent, sClean |-> FALSE]

\* Token-wise three-way merge from B: keep main's tokens unless the device
\* removed them since B, add the device's tokens new since B.
Merge3(B, M, D) == (M \ (B \ D)) \cup (D \ B)

\* Today's server decision from the claimed base.
Legacy(P) ==
  LET B == Content(P.base)
      M == Content(Tip)
      D == P.content
      K == Content(P.parent)
  IN IF D = K \/ M = D \/ D = B THEN {[conflict |-> FALSE, content |-> M]}
     ELSE IF M = B THEN {[conflict |-> FALSE, content |-> D]}
     ELSE {[conflict |-> TRUE, content |-> M], [conflict |-> FALSE, content |-> Merge3(B, M, D)]}

\* ------------------------------------------------------------ ghost verdicts
\* loss: a token left main without a conflict and d had not deleted it on
\*   purpose; unseenForeign: d's proposal removed a token of device a that d
\*   never had on disk or in its editor; delDropped: a token d deleted on
\*   purpose is still in main after d's proposal integrated, or an OBTS write
\*   put it back on d's disk.
NoLast == [dev |-> None, conflict |-> FALSE, loss |-> FALSE,
           unseenForeign |-> FALSE, delDropped |-> FALSE, obtsWrite |-> FALSE, ruled |-> FALSE,
           ownPath |-> "none"]
Verdict(P, before, o) ==
  LET lost == before \ o.content IN
  [NoLast EXCEPT !.dev = "d", !.conflict = o.conflict,
   !.loss = ~o.conflict /\ ~(lost \subseteq P.del),
   !.unseenForeign = ~o.conflict /\ ~((lost \cap ATokens) \subseteq P.seen),
   !.delDropped = ~o.conflict /\ o.content \cap P.del # {},
   !.ruled = P.ruled]

NoBuffer == [on |-> FALSE, content |-> {}, base |-> 1]
NoPending == [content |-> {}, parent |-> 1, base |-> 1, del |-> {}, seen |-> {}, ruled |-> FALSE, clean |-> FALSE]

Init ==
  /\ main = <<Entry({}, "initial", None, {}, 0)>>
  /\ d = [disk |-> {}, known |-> 1, base |-> 1, seen |-> {}, deleted |-> {},
          pending |-> NoPending, up |-> "none", upEntry |-> 0, conflictAt |-> 0,
          rebased |-> FALSE, buffer |-> NoBuffer, wrec |-> FALSE, owrite |-> FALSE, wtgt |-> 0, cap |-> MaxMain, floor |-> 0]
  /\ g = [last |-> NoLast, ev |-> None, aChanged |-> FALSE, aRemoved |-> FALSE,
          restores |-> 0, claimed |-> FALSE]

\* ------------------------------------------------------------ device d
\* Tokens of one author are interchangeable, so a fresh token is chosen
\* canonically (symmetry reduction).
FreshD == CHOOSE tok \in DTokens \ d.seen : TRUE
\* What the editor shows: the stale buffer if there is one, else the disk.
View == IF d.buffer.on THEN d.buffer.content ELSE d.disk

\* `deleted` after a step: a token stops counting as deleted on purpose once
\* the editor shows it again.
DeletedAfter(del, view) == (d.deleted \cup del) \ view

\* The user edits what the editor shows and the editor saves it. A save from
\* a stale buffer replaces the disk and takes the buffer's base.
UserSave(new, del) ==
  LET stale == d.buffer.on IN
  /\ d' = [d EXCEPT !.disk = new,
                    !.base = IF stale THEN d.buffer.base ELSE @,
                    !.buffer = NoBuffer,
                    !.seen = @ \cup new,
                    !.deleted = DeletedAfter(del, new),
                    !.rebased = @ \/ (stale /\ StaleSaveRebases /\ d.up # "none"),
                    \* a stale save takes the buffer's base: a new record
                    !.floor = IF stale THEN 0 ELSE @]
  /\ g' = [g EXCEPT !.last = NoLast,
                    !.ev = IF stale /\ (d.disk \ new) \ del # {} THEN "staleSave" ELSE None]
  /\ UNCHANGED main

LocalAdd ==
  /\ DTokens \ d.seen # {}
  /\ UserSave(View \cup {FreshD}, {})

\* A deliberate deletion of any token the user sees. It is not a loss.
LocalDelete ==
  /\ DDeletes
  /\ \E tok \in View : UserSave(View \ {tok}, {tok})

\* Another local program edits the disk under a stale editor buffer.
SecondWriterEdit ==
  /\ SecondWriter /\ d.buffer.on /\ DTokens \ d.seen # {}
  /\ d' = [d EXCEPT !.disk = @ \cup {FreshD}, !.seen = @ \cup {FreshD}]
  /\ g' = [g EXCEPT !.last = NoLast, !.ev = "secondWrite"]
  /\ UNCHANGED main

\* Adversarial (today): any entry no newer than the true origin of the bytes
\* (d.base, a ghost in this mode). The newest index per content stands for
\* all: the server decision reads contents only.
OlderBases ==
  {b \in 1..(IF d.cap < d.base THEN d.cap ELSE d.base) : \A b2 \in (b + 1)..d.base : Content(b2) # Content(b)}
Own == ClaimMode = "ownlineage"
OwnEntry(i) ==
  /\ main[i].sDev = "d"
  /\ IF LineageMode = "authored" THEN main[i].kind \in {"ff", "merge", "resolution"}
     ELSE main[i].kind \in {"ff", "merge"} /\ main[i].content = main[i].sContent
OwnLineage(b) == \A i \in (b + 1)..d.known : Content(i) # Content(i - 1) => OwnEntry(i)
\* Ghost for the follow-up: an OBTS write into p while (a) holds from the true
\* origin of the bytes to the target: "own" = the target's bytes are an own
\* unchanged upload's, "base" = no entry in range changes p.
OwnLineageFrom(b, t) == \A i \in (b + 1)..t : Content(i) # Content(i - 1) => OwnEntry(i)
OwnPathKind(write, t) ==
  IF ~write \/ ~OwnLineageFrom(d.base, t) THEN "none"
  ELSE IF \E i \in (d.base + 1)..t : Content(i) # Content(i - 1) THEN "own" ELSE "base"
\* RecordLife "lastwrite" (follow-up): condition (b) reads a durable per-path
\* record of the target the last OBTS write to p wrote (d.wtgt, overwritten by
\* the next write, never retired). (b) holds when every own upload in (B, T]
\* that changes p was captured on a parent that already contains that write.
LastWriteOK(b) ==
  \A i \in (b + 1)..d.known : (Content(i) # Content(i - 1) /\ OwnEntry(i)) => d.wtgt <= main[i].sParent
\* "horizoncap" (follow-up): also every own upload in range was captured while
\* no write record on p was live (so no editor could hold pre-write bytes).
CapOK(b) ==
  \A i \in (b + 1)..d.known : (Content(i) # Content(i - 1) /\ OwnEntry(i)) =>
     d.wtgt <= main[i].sParent /\ main[i].sClean
WriteOK(b) ==
  CASE RecordLife = "lastwrite" -> LastWriteOK(b)
    [] RecordLife = "horizoncap" -> ~d.wrec /\ CapOK(b)
    [] RecordLife = "horizonlw" -> ~d.wrec /\ LastWriteOK(b)
    [] OTHER -> ~d.wrec
ClaimFor(b) == IF Own /\ OwnLineage(b) /\ WriteOK(b) THEN d.known ELSE b
\* ClaimMovesHeld: after a claim of T the records that held B on p hold T
\* (d.floor), so the records offer T or a base no older than T.
HeldBases ==
  IF ClaimMovesHeld /\ d.floor > 0 THEN {d.floor} \cup {b \in OlderBases : b >= d.floor} ELSE OlderBases
Claims == IF Exact THEN {d.base} ELSE {ClaimFor(b) : b \in HeldBases}

CaptureUpload ==
  /\ d.up = "none" /\ d.disk # Content(d.known)
  /\ \E b0 \in IF Exact THEN {d.base} ELSE HeldBases :
     LET b == IF Exact THEN b0 ELSE ClaimFor(b0)
         claimed == b # b0 IN
     \* A base newer than the bytes' true origin is the rule's doing: a claim,
     \* or a record the rule moved to an earlier claim's T.
     /\ d' = [d EXCEPT !.pending = [content |-> d.disk, parent |-> d.known, base |-> b,
                                   del |-> d.deleted, seen |-> d.seen, ruled |-> claimed \/ b0 > d.base,
                                   clean |-> ~d.wrec],
                      !.up = "unsettled", !.rebased = FALSE, !.owrite = FALSE,
                      !.floor = IF ClaimMovesHeld /\ claimed THEN d.known ELSE @]
     /\ g' = [g EXCEPT !.last = NoLast, !.claimed = claimed /\ Content(b) # Content(b0),
                       !.ev = IF claimed /\ Content(b) # Content(b0) THEN "claimMain"
                              \* the proposal after a claimed one, at local_main without a claim
                              ELSE IF g.claimed /\ ~claimed /\ b = d.known THEN "ordinaryAfterClaim"
                              ELSE None]
  /\ UNCHANGED main

\* The write record after an OBTS write: set, or (RecordLost) left as it was.
RecChoices(write) == IF ~write THEN {d.wrec} ELSE IF RecordLost THEN {TRUE, d.wrec} ELSE {TRUE}

StaleChoices(write) == IF write /\ StaleBuffer /\ ~d.buffer.on THEN BOOLEAN ELSE {FALSE}

\* Verdict of an OBTS write of `new` onto d's disk: whether it wrote, and
\* whether it put back a token d deleted on purpose.
WriteVerdict(write, new) ==
  [NoLast EXCEPT !.obtsWrite = write, !.delDropped = write /\ new \cap d.deleted # {}]

\* Rebuild from server main while an upload is queued (captured, not yet integrated).
RebuildFromMain ==
  /\ RebuildMode # "off" /\ d.up = "unsettled"
  /\ CASE RebuildMode = "overwrite" ->
            LET write == d.disk # Content(Tip) IN
            \E stale \in StaleChoices(write), rec \in RecChoices(write) :
              LET buf == IF stale THEN [on |-> TRUE, content |-> d.disk, base |-> d.base] ELSE d.buffer IN
              /\ d' = [d EXCEPT !.disk = Content(Tip), !.known = Tip,
                                !.base = IF write THEN Tip ELSE @,
                                !.seen = @ \cup Content(Tip),
                                !.deleted = DeletedAfter({}, IF buf.on THEN buf.content ELSE Content(Tip)),
                                !.rebased = @ \/ write, !.owrite = @ \/ write,
                                !.floor = IF write THEN 0 ELSE @,
                                !.buffer = buf, !.wrec = rec,
                                !.wtgt = IF write /\ rec THEN Tip ELSE @]
              /\ g' = [g EXCEPT !.last = WriteVerdict(write, Content(Tip)),
                                !.ev = IF write THEN "rebuildWrite" ELSE None]
       [] RebuildMode = "keep_bytes" ->
            /\ d' = [d EXCEPT !.known = Tip]
            /\ g' = [g EXCEPT !.last = NoLast,
                              !.ev = IF d.disk # Content(Tip) THEN "rebuildKeep" ELSE None]
       [] OTHER ->
            /\ UNCHANGED d
            /\ g' = [g EXCEPT !.last = NoLast,
                              !.ev = IF d.disk # Content(Tip) THEN "rebuildKeep" ELSE None]
  /\ UNCHANGED main

\* local_head is the captured commit until the next apply or rebuild moves
\* local_main away from its parent.
HeadIsCommit == d.up # "none" /\ d.known = d.pending.parent
DerivesFromUpload == AckDefer /\ d.up # "none" /\ ~d.owrite
AuthoringBase(t) ==
  IF (HeadIsCommit \/ DerivesFromUpload) /\ d.up = "integrated" /\ d.upEntry <= t THEN d.pending.content ELSE Content(d.known)
CleanDisk == IF HeadIsCommit \/ DerivesFromUpload THEN d.disk = d.pending.content ELSE d.disk = Content(d.known)
\* No apply while an upload is unsettled. While d's upload is in conflict the
\* client may apply a pull target it retained from before the conflict.
ApplyTargets ==
  CASE d.up \in {"none", "integrated"} -> (d.known + 1)..Tip
    [] d.up = "conflict" /\ RetainedTarget -> (d.known + 1)..d.conflictAt
    [] OTHER -> {}
ApplyTarget ==
  /\ \E t \in ApplyTargets :
     LET settles == d.up = "integrated" /\ d.upEntry <= t
         \* Exact rule: own upload accepted unchanged and not re-based since capture.
         moves == settles /\ Content(d.upEntry) = d.pending.content /\ ~d.rebased
         base0 == IF moves THEN d.upEntry ELSE d.base
         clean == IF Exact /\ ApplyClean = "tracked_base"
                    THEN d.disk = Content(base0) \/ (settles /\ d.disk = d.pending.content)
                    ELSE CleanDisk /\ Content(t) # AuthoringBase(t)
         write == clean /\ Content(t) # d.disk
         todayWrite == CleanDisk /\ Content(t) # AuthoringBase(t) /\ Content(t) # d.disk
         \* The record of an earlier OBTS write ends when own bytes are accepted unchanged.
         ends == settles /\ Content(d.upEntry) = d.pending.content /\
                 (RecordLife = "accept" \/ (RecordLife \in {"accept_nostale", "horizonob"} /\ ~d.rebased /\ ~d.buffer.on))
     IN \E stale \in StaleChoices(write), rec \in RecChoices(write) :
       LET buf == IF stale THEN [on |-> TRUE, content |-> d.disk, base |-> base0] ELSE d.buffer
           disk2 == IF write THEN Content(t) ELSE d.disk
       IN
       \* A crash between a write and its record also reloads the editor.
       /\ (write /\ ~rec /\ RecordLife \in {"horizon", "horizonlw", "horizonob", "horizoncap"}) => ~stale
       /\ d' = [d EXCEPT !.disk = disk2,
                         !.base = IF write THEN t ELSE base0,
                         !.seen = @ \cup disk2,
                         !.deleted = DeletedAfter({}, IF buf.on THEN buf.content ELSE disk2),
                         !.known = t,
                         !.up = IF settles THEN "none" ELSE @,
                         !.pending = IF settles THEN NoPending ELSE @,
                         !.rebased = IF settles THEN FALSE ELSE @ \/ write,
                         !.owrite = IF settles THEN FALSE ELSE @ \/ write,
                         \* a write records a new base; an accepted unchanged upload settles the records
                         !.floor = IF write \/ moves THEN 0 ELSE @,
                         !.buffer = buf,
                         !.wrec = IF write THEN rec ELSE IF ends THEN FALSE ELSE @,
                         !.wtgt = IF write /\ rec THEN t ELSE @,
                         !.cap = IF CatchupM0 /\ write /\ d.up = "integrated" /\ t < d.upEntry /\ d.base < @
                                 THEN d.base ELSE @]
       /\ g' = [g EXCEPT !.last = [WriteVerdict(write, Content(t)) EXCEPT !.ownPath = OwnPathKind(write, t)],
                         !.ev = CASE write /\ d.up = "conflict" -> "retainedWrite"
                                  \* the tracked-base clean check defers where today's apply writes
                                  [] ~write /\ todayWrite -> "deferByBase"
                                  [] moves /\ Exact -> "pointerMove"
                                  \* accepted unchanged, but re-based since capture
                                  [] settles /\ Content(d.upEntry) = d.pending.content /\ ~moves -> "moveBlocked"
                                  [] OTHER -> None]
  /\ UNCHANGED main

\* ------------------------------------------------------------ server
IntegrateDevice ==
  /\ d.up = "unsettled" /\ Tip < MaxMain
  /\ \E o \in Legacy(d.pending) :
       LET P == d.pending
           kind == IF P.parent = Tip /\ o.content = P.content THEN "ff" ELSE "merge"
       IN /\ g' = [g EXCEPT !.last = Verdict(P, Content(Tip), o),
                            !.ev = IF ~o.conflict /\ Content(Tip) \ o.content # {} THEN "deleteLanded" ELSE None]
          /\ IF o.conflict
               THEN /\ d' = [d EXCEPT !.up = "conflict", !.conflictAt = Tip]
                    /\ UNCHANGED main
               ELSE /\ main' = Append(main, [Entry(o.content, kind, "d", P.content, P.parent) EXCEPT !.sClean = P.clean])
                    /\ d' = [d EXCEPT !.up = "integrated", !.upEntry = Tip + 1,
                                      !.cap = IF P.base <= @ THEN MaxMain ELSE @]

UsedA == UNION {Content(i) : i \in 1..Tip} \cap ATokens
\* Device a: honest writer on main's head; adds a token, leaves p unchanged,
\* or (ARemoves, once) deletes a token on purpose.
OtherDevicePush ==
  /\ Tip < MaxMain
  /\ \E new \in {Content(Tip)} \cup
        (IF AChangesP /\ ATokens \ UsedA # {} THEN {Content(Tip) \cup {CHOOSE tok \in ATokens \ UsedA : TRUE}} ELSE {}) \cup
        (IF AChangesP /\ ARemoves /\ ~g.aRemoved THEN {Content(Tip) \ {tok} : tok \in Content(Tip)} ELSE {}) :
       /\ main' = Append(main, Entry(new, "ff", "a", new, 0))
       /\ g' = [g EXCEPT !.aChanged = @ \/ new # Content(Tip),
                         !.aRemoved = @ \/ ~(Content(Tip) \subseteq new),
                         !.last = [NoLast EXCEPT !.dev = "a"], !.ev = None]
  /\ UNCHANGED d

\* The owner resolves d's open conflict on top of current main.
ResolutionContent(choice) ==
  CASE choice = "use_device" -> d.pending.content
    [] choice = "keep_server" -> Content(Tip)
    [] OTHER -> Content(Tip) \cup d.pending.content
ResolveConflict ==
  /\ d.up = "conflict" /\ Tip < MaxMain
  /\ \E choice \in Resolutions :
       /\ main' = Append(main, Entry(ResolutionContent(choice), "resolution", "d", d.pending.content, d.pending.parent))
       /\ d' = [d EXCEPT !.up = "integrated", !.upEntry = Tip + 1]
       /\ g' = [g EXCEPT !.last = NoLast, !.ev = None]

\* The owner restores p to any earlier entry or integrated device commit.
RestoreSources ==
  {Content(k) : k \in 1..Tip} \cup
  {main[k].sContent : k \in {i \in 1..Tip : main[i].kind \in {"merge", "resolution"}}}
RestoreHistory ==
  /\ g.restores < MaxRestores /\ Tip < MaxMain
  /\ \E src \in RestoreSources :
       /\ src # Content(Tip)
       /\ main' = Append(main, Entry(src, "restore", "owner", src, 0))
  /\ g' = [g EXCEPT !.restores = @ + 1, !.last = NoLast, !.ev = None]
  /\ UNCHANGED d

\* A horizon elapses and retires: the record of the write is gone.
\* "horizon" and "horizonlw" (follow-up): the horizon elapses only when no
\* editor still holds pre-write bytes, the assumption behind today's 3 s
\* horizon plus drain.
RetireRecord ==
  /\ RecordLife \in {"any", "horizon", "horizonlw", "horizonob", "horizoncap"} /\ d.wrec
  /\ (RecordLife = "any" \/ ~d.buffer.on)
  \* "horizonob": a horizon over a file that differs from local_main's entry
  \* leaves an obligation that keeps the write doubt (it does not retire).
  /\ (RecordLife # "horizonob" \/ d.disk = Content(d.known))
  /\ d' = [d EXCEPT !.wrec = FALSE]
  /\ g' = [g EXCEPT !.last = NoLast, !.ev = "retire"]
  /\ UNCHANGED main

\* Every bounded history may stop; the stutter keeps TLC from reporting deadlock.
Idle == UNCHANGED vars
Next == LocalAdd \/ LocalDelete \/ SecondWriterEdit \/ CaptureUpload \/ RebuildFromMain
  \/ ApplyTarget \/ RetireRecord \/ IntegrateDevice \/ OtherDevicePush \/ ResolveConflict \/ RestoreHistory \/ Idle
Spec == Init /\ [][Next]_vars

\* ------------------------------------------------------------ properties
TypeOK ==
  /\ Tip \in 1..MaxMain
  /\ \A i \in 1..Tip : main[i].content \subseteq DTokens \cup ATokens
       /\ main[i].kind \in {"initial", "ff", "merge", "resolution", "restore"}
  /\ d.known \in 1..Tip /\ d.base \in 1..Tip
  /\ d.disk \subseteq d.seen /\ d.seen \subseteq DTokens \cup ATokens
  /\ d.deleted \subseteq d.seen \ View
  /\ d.up \in {"none", "unsettled", "conflict", "integrated"}
  /\ (d.up # "none" => d.pending.parent <= d.known /\ d.pending.base <= d.pending.parent)
  /\ d.base <= d.known

\* Rule 1 (writing alone never conflicts): no conflict while device a has
\* never changed p and the owner has never restored it.
SingleWriterNeverConflicts == ~g.aChanged /\ g.restores = 0 => ~g.last.conflict
\* Rule 1 for deletions: with d the only writer, d's deliberate deletions reach
\* main and no OBTS write puts a deleted token back on d's disk.
SingleWriterDeletionsLand == ~g.aChanged /\ g.restores = 0 => ~g.last.delDropped
\* Why rule 1 holds (or not): with d the only writer, OBTS never writes p on
\* d's disk (no apply, rebuild or retained target replaces d's bytes).
SingleWriterNoObtsWrite == ~g.aChanged /\ g.restores = 0 => ~g.last.obtsWrite
\* Rule 2: no token leaves main without a conflict unless d deleted it on purpose.
NoSilentLoss == ~g.last.loss
\* Rule 2 restricted to uploads whose base the own-lineage decision replaced:
\* separates the decision's own losses from those of today's older claims.
NoSilentLossByRule == ~(g.last.loss /\ g.last.ruled)
NoUnseenForeignRemovalByRule == ~(g.last.unseenForeign /\ g.last.ruled)
\* Rule 2 (weaker): d's proposal never removes a token of device a d never had.
NoUnseenForeignRemoval == ~g.last.unseenForeign
\* Client diagnostic: the tracked base is a true ancestor of the bytes: every
\* token of the base missing from the disk was deleted on purpose.
TrackedBaseIsAncestor == Content(d.base) \ d.disk \subseteq d.deleted

\* Reachability witnesses: each names a state TLC must find.
ReachConflict == ~g.last.conflict
ReachStaleSave == g.ev # "staleSave"
ReachSecondWrite == g.ev # "secondWrite"
ReachRetainedWrite == g.ev # "retainedWrite"
ReachRebuildWrite == g.ev # "rebuildWrite"
ReachRebuildKeep == g.ev # "rebuildKeep"
ReachDeleteLanded == g.ev # "deleteLanded"
ReachPointerMove == g.ev # "pointerMove"
ReachMoveBlocked == g.ev # "moveBlocked"
ReachDeferByBase == g.ev # "deferByBase"
ReachClaimMain == g.ev # "claimMain"
ReachOrdinaryAfterClaim == g.ev # "ordinaryAfterClaim"
\* Follow-up probes: no OBTS write into p while (a) holds (expected to be
\* reachable only through the retained target), and none that writes other
\* bytes than an own accepted upload's.
NoWriteOnOwnPath == g.last.ownPath = "none"
NoBaseBytesOnOwnPath == g.last.ownPath # "base"
NoOwnBytesOnOwnPath == g.last.ownPath # "own"
ReachRetire == g.ev # "retire"

\* Compact trace view (ALIAS): main's contents, d's client state, verdicts.
Alias == [main |-> [i \in 1..Tip |-> main[i].content],
          mainKind |-> [i \in 1..Tip |-> main[i].kind \o "/" \o main[i].sDev],
          disk |-> d.disk, view |-> View, base |-> d.base, known |-> d.known,
          up |-> d.up, upEntry |-> d.upEntry, rebased |-> d.rebased, wrec |-> d.wrec, floor |-> d.floor,
          pending |-> IF d.up = "none" THEN "-"
                      ELSE [content |-> d.pending.content, parent |-> d.pending.parent,
                            base |-> d.pending.base, del |-> d.pending.del],
          buffer |-> IF d.buffer.on THEN [content |-> d.buffer.content, base |-> d.buffer.base] ELSE "-",
          deleted |-> d.deleted, ev |-> g.ev,
          last |-> g.last, aChanged |-> g.aChanged, restores |-> g.restores]
=============================================================================
