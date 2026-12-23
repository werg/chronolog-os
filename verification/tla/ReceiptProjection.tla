---- MODULE ReceiptProjection ----
\* Actual is the real kernel-reentry-receipt.mjs projection. Vary one
\* field at a time against an approved chain whose horizon is three.
EXTENDS Naturals
CONSTANT Actual(_, _, _)
VARIABLES status, sequence, mismatch, decision
vars == <<status, sequence, mismatch, decision>>
Init ==
  /\ status \in {"runnable", "cancelled", "terminated"}
  /\ sequence \in 1..4
  /\ mismatch \in {"none", "log", "id", "topic", "definition", "payloadLog",
                    "payloadDefinition", "payloadSequence", "predecessor", "stateRef"}
  /\ decision = "unchecked"
Project ==
  /\ decision = "unchecked"
  /\ decision' = IF mismatch = "none" /\ sequence <= 3
                    /\ (status = "terminated" \/ (status = "runnable" /\ sequence = 3))
                 THEN "allow" ELSE "deny"
  /\ UNCHANGED <<status, sequence, mismatch>>
Done == decision # "unchecked" /\ UNCHANGED vars
Next == Project \/ Done

MatchesReceipt == decision = "unchecked" \/ decision = Actual(status, sequence, mismatch)
====
