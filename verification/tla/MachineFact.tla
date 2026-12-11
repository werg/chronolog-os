---- MODULE MachineFact ----
\* packages/vm/src/{machines.mjs,machine-host/vm-topic.mjs}
\* A session command with requires.step writes the drive and one SQL topic.
\* Each successful fact increments all counters. A competing fact can advance
\* the session, or an independent edit can change a read dependency.
EXTENDS Naturals
VARIABLES step, drive, db, pending, required, revision, claim, observed, foldedAt, accepted
vars == <<step, drive, db, pending, required, revision, claim, observed, foldedAt, accepted>>
Init ==
  /\ step = 0 /\ drive = 0 /\ db = 0 /\ pending = "none" /\ required = 0
  /\ revision = 0 /\ claim = 0 /\ observed = 0 /\ foldedAt = 0 /\ accepted = "none"

Submit ==
  /\ step < 2 /\ pending = "none"
  /\ pending' \in {"valid", "wrongOwner", "undeclared"}
  /\ required' = step /\ claim' = revision
  /\ UNCHANGED <<step, drive, db, revision, observed, foldedAt, accepted>>
Edit ==
  /\ pending # "none" /\ revision = 0
  /\ revision' = 1
  /\ UNCHANGED <<step, drive, db, pending, required, claim, observed, foldedAt, accepted>>
Compete ==
  /\ pending # "none" /\ step < 2
  /\ step' = step + 1 /\ drive' = drive + 1 /\ db' = db + 1
  /\ UNCHANGED <<pending, required, revision, claim, observed, foldedAt, accepted>>

\* A stale read invalidates the attestation. Re-execution uses the current
\* input. The explicit session step remains a hard precondition.
Apply ==
  /\ pending # "none" /\ pending # "wrongOwner" /\ pending # "undeclared"
  /\ required = step
  /\ observed' = IF claim = revision THEN claim ELSE revision
  /\ foldedAt' = revision /\ accepted' = pending
  /\ step' = required + 1 /\ drive' = drive + 1 /\ db' = db + 1
  /\ pending' = "none"
  /\ UNCHANGED <<required, revision, claim>>
\* A failed applyFrom or rejected command leaves all topics untouched.
Reject ==
  /\ pending # "none"
  /\ pending' = "none" /\ drive' = drive
  /\ UNCHANGED <<step, db, required, revision, claim, observed, foldedAt, accepted>>
Done == step = 2 /\ pending = "none" /\ UNCHANGED vars
Next == Submit \/ Edit \/ Compete \/ Apply \/ Reject \/ Done

AuthorizedCommand == accepted \in {"none", "valid"}
AtomicFact == step = drive /\ drive = db
CurrentReadSet == observed = foldedAt
====
