---- MODULE ReceiptDelivery ----
\* One native-reentry completion and a transactional sink, as exercised by
\* tests/native-reentry-reducer.test.mjs. The sink persists its receipt and
\* application state together. Arbitrary remote services need not do so.
EXTENDS Naturals
VARIABLES prefix, release, releases, phase, applied, stored
vars == <<prefix, release, releases, phase, applied, stored>>
Init ==
  /\ prefix = "proposed" /\ release = "none" /\ releases = 0
  /\ phase = "idle" /\ applied = 0 /\ stored = FALSE

\* Before settlement the winning prefix can still be a cancellation.
Settle ==
  /\ prefix = "proposed"
  /\ prefix' \in {"settled", "cancelled"}
  /\ UNCHANGED <<release, releases, phase, applied, stored>>
Request ==
  /\ prefix = "settled"
  /\ \E intention \in {"local", "copiedLog", "wrongDigest"} :
       /\ intention # "copiedLog" /\ intention # "wrongDigest"
       /\ release' = intention
  /\ releases' = IF releases = 0 THEN 1 ELSE releases
  /\ UNCHANGED <<prefix, phase, applied, stored>>

\* Dispatch can fail before the transaction or after commit but before
\* the reply. A retry with the same effect key reuses the durable result.
Dispatch ==
  /\ releases = 1 /\ phase = "idle"
  /\ phase' = "sending"
  /\ UNCHANGED <<prefix, release, releases, applied, stored>>
Transact ==
  /\ phase = "sending"
  /\ applied' = IF stored THEN applied ELSE applied + 1
  /\ stored' = TRUE /\ phase' = "reply"
  /\ UNCHANGED <<prefix, release, releases>>
LoseReplyOrCrash ==
  /\ phase \in {"sending", "reply"}
  /\ phase' = "unknown"
  /\ UNCHANGED <<prefix, release, releases, applied, stored>>
Reopen ==
  /\ phase = "unknown"
  /\ phase' = "idle"
  /\ UNCHANGED <<prefix, release, releases, applied, stored>>
Confirm ==
  /\ phase = "reply" \/ (phase = "unknown" /\ stored)
  /\ phase' = "done"
  /\ UNCHANGED <<prefix, release, releases, applied, stored>>
Done == (prefix = "cancelled" \/ phase = "done") /\ UNCHANGED vars
Next == Settle \/ Request \/ Dispatch \/ Transact \/ LoseReplyOrCrash \/ Reopen \/ Confirm \/ Done

SettledOnly == releases > 0 => prefix = "settled"
LocalPayloadOnly == releases > 0 => release = "local"
UniqueRelease == releases <= 1
AtMostOnce == applied <= 1
AtomicReceipt == stored = (applied = 1)
CompletionHasReceipt == phase = "done" => stored /\ applied = 1
====
