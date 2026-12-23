---- MODULE DesktopModeration ----
\* Tendriller docs/tutorial/templates/desktop/domain.mjs (the window manager:
\* openWindow, saveGui, setSeat, setWindowAccess, kick), the page log's
\* authority (ban, withdraw) and session/log-admission.mjs withdrawSince, as
\* the Desktop's moderation panel uses them.
\* Bound: three actors, the page's creator and administrator, a member who
\* owns the shared app window W, and an anonymous guest; a room of two windows
\* besides W, a guest cap of one (four in domain.mjs: the same comparison), one
\* seat on W, an undo time T the clock passes once, and three facts. Every
\* replica folds a fact against the same authority state, so one fold stands
\* for all of them. A refused fact changes nothing and is not modelled. Saves
\* on W are named by author and by whether they come before or after T; a
\* member's save made on top of a guest's after-T save depends on it. Live
\* signals (cursors, presence) are not facts and are not modelled.
\* `seen` records what an accepted fact must never be, checked on each
\* transition apart from the guards, so it stays empty unless a guard breaks.
EXTENDS Naturals
Actors == {"admin", "member", "guest"}
Room == 2
GuestCap == 1
MaxSteps == 3
VARIABLES banned, access, gw, mw, seat, facts, era, steps, seen
vars == <<banned, access, gw, mw, seat, facts, era, steps, seen>>

Init ==
  /\ banned = {} /\ access = "write" /\ gw = 0 /\ mw = 0 /\ seat = "none"
  /\ facts = {} /\ era = "before" /\ steps = 0 /\ seen = {}

Standing(a) == a \notin banned
MayUseW(a) == Standing(a) /\ (a # "guest" \/ access = "write")
Wins(a) == IF a = "guest" THEN gw ELSE mw
Full == gw + mw >= Room
NewFact(a) == IF a = "guest" THEN (IF era = "before" THEN "guestBefore" ELSE "guestAfter")
              ELSE IF "guestAfter" \in facts THEN "memberOnGuest" ELSE "member"
\* What undo since T takes away: the guest's saves after T and what was built on them
Gone == facts \cap {"guestAfter", "memberOnGuest"}
\* Others' facts the undo lists as refused
Reported == Gone \cap {"memberOnGuest"}

Breaches(a, c, s) ==
  (IF a = "guest" /\ c \in {"open", "save", "seat"} /\ "guest" \in banned THEN {"NoBannedWrite"} ELSE {}) \cup
  (IF a = "guest" /\ c \in {"save", "seat"} /\ access = "read" THEN {"WatchOnlyHonoured"} ELSE {}) \cup
  (IF a # "admin" /\ c \in {"ban", "kick", "withdraw"} THEN {"OnlyAdminsModerate"} ELSE {}) \cup
  (IF a = "guest" /\ c = "access" THEN {"OnlyAdminsModerate"} ELSE {}) \cup
  (IF c \in {"ban", "kick"} /\ s = "admin" THEN {"CreatorStays"} ELSE {})

Step == steps < MaxSteps /\ steps' = steps + 1

OpenOk(a) == Standing(a) /\ (a # "guest" \/ gw < GuestCap)
Open(a) ==
  \/ /\ OpenOk(a) /\ ~Full
     /\ gw' = IF a = "guest" THEN gw + 1 ELSE gw
     /\ mw' = IF a = "member" THEN mw + 1 ELSE mw
     /\ seen' = seen \cup Breaches(a, "open", "none")
     /\ UNCHANGED <<banned, access, seat, facts, era>>
  \* A full room: a member's window may close anyone's unpinned window, a guest's only its own
  \/ /\ OpenOk(a) /\ Full
     /\ \E b \in {"member", "guest"} :
          /\ Wins(b) > 0 /\ (a # "guest" \/ b = "guest")
          /\ gw' = gw + (IF a = "guest" THEN 1 ELSE 0) - (IF b = "guest" THEN 1 ELSE 0)
          /\ mw' = mw + (IF a = "member" THEN 1 ELSE 0) - (IF b = "member" THEN 1 ELSE 0)
          /\ seen' = seen \cup Breaches(a, "open", "none") \cup (IF a = "guest" /\ b # "guest" THEN {"GuestsEvictOwn"} ELSE {})
     /\ UNCHANGED <<banned, access, seat, facts, era>>

Save(a) ==
  /\ MayUseW(a)
  /\ facts' = facts \cup {NewFact(a)}
  /\ seen' = seen \cup Breaches(a, "save", "none")
  /\ UNCHANGED <<banned, access, gw, mw, seat, era>>

Seat(a) ==
  /\ MayUseW(a) /\ seat = "none"
  /\ seat' = a
  /\ seen' = seen \cup Breaches(a, "seat", "none")
  /\ UNCHANGED <<banned, access, gw, mw, facts, era>>

\* Watch-only for guests: W's owner (the member) or an administrator
SetAccess(a, v) ==
  /\ a # "guest" /\ access' = v
  /\ seen' = seen \cup Breaches(a, "access", "none")
  /\ UNCHANGED <<banned, gw, mw, seat, facts, era>>

Ban(a, s, b) ==
  /\ a = "admin" /\ s \in {"member", "guest"}
  /\ banned' = IF b THEN banned \cup {s} ELSE banned \ {s}
  /\ seen' = seen \cup Breaches(a, "ban", s)
  /\ UNCHANGED <<access, gw, mw, seat, facts, era>>

Kick(a, s) ==
  /\ a = "admin" /\ s # "admin"
  /\ gw' = IF s = "guest" THEN 0 ELSE gw
  /\ mw' = IF s = "member" THEN 0 ELSE mw
  /\ seat' = IF seat = s THEN "none" ELSE seat
  /\ seen' = seen \cup Breaches(a, "kick", s) \cup
       (IF seat' = s \/ (s = "guest" /\ gw' > 0) \/ (s = "member" /\ mw' > 0) THEN {"KickClears"} ELSE {})
  /\ UNCHANGED <<banned, access, facts, era>>

\* Undo since T (withdrawSince): the removed facts are checked against what was there before
Withdraw(a) ==
  /\ a = "admin"
  /\ facts' = facts \ Gone
  /\ seen' = seen \cup Breaches(a, "withdraw", "guest") \cup
       (IF ~((facts \ facts') \subseteq {"guestAfter", "memberOnGuest"}) THEN {"UndoOnlySince"} ELSE {}) \cup
       (IF facts' \cap {"guestAfter", "memberOnGuest"} # {} THEN {"UndoComplete"} ELSE {}) \cup
       (IF ~(((facts \ facts') \ {"guestBefore", "guestAfter"}) \subseteq Reported) THEN {"UndoReported"} ELSE {})
  /\ UNCHANGED <<banned, access, gw, mw, seat, era>>

Fact ==
  \/ \E a \in {"member", "guest"} : Open(a) \/ Save(a) \/ Seat(a)
  \/ \E a \in Actors, v \in {"read", "write"} : SetAccess(a, v)
  \/ \E a \in Actors, s \in Actors, b \in BOOLEAN : Ban(a, s, b)
  \/ \E a \in Actors, s \in Actors : Kick(a, s)
  \/ \E a \in Actors : Withdraw(a)

Tick ==
  /\ era = "before" /\ era' = "after"
  /\ UNCHANGED <<banned, access, gw, mw, seat, facts, steps, seen>>

Done == steps = MaxSteps /\ UNCHANGED vars
Next == (Step /\ Fact) \/ Tick \/ Done

NoBannedWrite == "NoBannedWrite" \notin seen
WatchOnlyHonoured == "WatchOnlyHonoured" \notin seen
OnlyAdminsModerate == "OnlyAdminsModerate" \notin seen
CreatorStays == "CreatorStays" \notin seen /\ "admin" \notin banned
KickClears == "KickClears" \notin seen
GuestCapHolds == gw <= GuestCap
GuestsEvictOwn == "GuestsEvictOwn" \notin seen
UndoOnlySince == "UndoOnlySince" \notin seen
UndoComplete == "UndoComplete" \notin seen
UndoReported == "UndoReported" \notin seen
====
