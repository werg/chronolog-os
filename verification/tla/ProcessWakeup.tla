---- MODULE ProcessWakeup ----
\* Actual is the table of listDueProcs observations at one logical time.
\* A deadline can be absent, earlier, exactly due or in the future.
EXTENDS Naturals
CONSTANT Actual(_, _, _, _, _)
VARIABLES status, step, inbox, http, deadline, reason
vars == <<status, step, inbox, http, deadline, reason>>
Init ==
  /\ status \in {"ready", "yielded", "running", "waiting", "killed", "exited"}
  /\ step \in 0..1 /\ inbox \in BOOLEAN /\ http \in {"none", "beside", "only"}
  /\ deadline \in {"none", "before", "now", "after"}
  /\ reason = "unchecked"

Inspect ==
  /\ reason = "unchecked"
  /\ reason' = IF status \in {"ready", "yielded"} THEN status
               ELSE IF status = "running" /\ step = 0 THEN status
               ELSE IF status # "waiting" \/ http = "only" THEN "idle"
               ELSE IF inbox THEN "inbox"
               ELSE IF deadline \in {"before", "now"} THEN "deadline"
               ELSE "idle"
  /\ UNCHANGED <<status, step, inbox, http, deadline>>
Done == reason # "unchecked" /\ UNCHANGED vars
Next == Inspect \/ Done

MatchesDriver == reason = "unchecked" \/ reason = Actual(status, step, inbox, http, deadline)
====
