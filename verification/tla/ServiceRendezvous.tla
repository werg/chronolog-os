---- MODULE ServiceRendezvous ----
\* Two watch observations and one virtual HTTP intention, with two potential dispatchers.
EXTENDS Naturals
VARIABLES cursor, wakes, live, winner, phase, calls, receipts
vars == <<cursor, wakes, live, winner, phase, calls, receipts>>
Init ==
  /\ cursor = 0 /\ wakes = 0 /\ live = TRUE /\ winner = 0
  /\ phase = "ready" /\ calls = 0 /\ receipts = 0
Seed ==
  /\ cursor = 0 /\ cursor' = 1
  /\ UNCHANGED <<wakes, live, winner, phase, calls, receipts>>
Observe ==
  /\ \E basis \in 1..2 :
       /\ basis = cursor /\ cursor < 3
       /\ cursor' = basis + 1 /\ wakes' = wakes + 1
  /\ UNCHANGED <<live, winner, phase, calls, receipts>>
Claim ==
  /\ phase = "ready" /\ live
  /\ winner' \in {1, 2} /\ phase' = "claimed"
  /\ UNCHANGED <<cursor, wakes, live, calls, receipts>>
Dispatch ==
  /\ phase = "claimed" /\ live
  /\ phase' = "sending" /\ calls' = calls + 1
  /\ UNCHANGED <<cursor, wakes, live, winner, receipts>>
Crash ==
  /\ phase = "sending" /\ phase' = "unknown"
  /\ UNCHANGED <<cursor, wakes, live, winner, calls, receipts>>
Retain ==
  /\ phase = "sending" /\ phase' = "retained"
  /\ UNCHANGED <<cursor, wakes, live, winner, calls, receipts>>
Cancel ==
  /\ live /\ phase # "done" /\ live' = FALSE
  /\ UNCHANGED <<cursor, wakes, winner, phase, calls, receipts>>
Complete ==
  /\ phase = "retained" /\ live
  /\ phase' = "done" /\ receipts' = receipts + 1
  /\ UNCHANGED <<cursor, wakes, live, winner, calls>>
Done == (phase = "done" \/ phase = "unknown" \/ ~live) /\ UNCHANGED vars
Next == Seed \/ Observe \/ Claim \/ Dispatch \/ Crash \/ Retain \/ Cancel \/ Complete \/ Done

OneWakePerCursor == wakes = IF cursor = 0 THEN 0 ELSE cursor - 1
SingleDispatch == calls <= 1
LiveCompletion == receipts > 0 => live /\ phase = "done"
====
