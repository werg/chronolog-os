---- MODULE SignedOsServices ----
\* packages/wasm-os/src/{staged-topic,os-services-topic,proc-tree-topic}.mjs
\* Bound: one staged effect and one sudo decision attempt. The signed fact
\* either applies this effect or rejects the whole batch. Signature checking
\* and log admission precede the reducer; file contents carry neither.
VARIABLES phase, action, source, author, decisionAuthor, applied, status
vars == <<phase, action, source, author, decisionAuthor, applied, status>>

Init ==
  /\ phase = "new" /\ action = "none" /\ source = "none"
  /\ author = "none" /\ decisionAuthor = "none" /\ applied = FALSE /\ status = "absent"

Stage ==
  /\ phase = "new" /\ phase' = "staged"
  /\ action' \in {"mail", "sudo", "signalWriters", "signalAnyone"}
  /\ source' \in {"sameFact", "staleFact", "vfsFile"}
  /\ author' \in {"guest", "writer", "admin"}
  /\ UNCHANGED <<decisionAuthor, applied, status>>

Apply ==
  /\ phase = "staged" /\ source = "sameFact"
  /\ (action # "signalWriters" \/ author # "guest")
  /\ phase' = "applied" /\ applied' = TRUE
  /\ status' = IF action = "sudo" THEN "pending" ELSE "absent"
  /\ UNCHANGED <<action, source, author, decisionAuthor>>

Reject ==
  /\ phase = "staged" /\ (source # "sameFact" \/ (action = "signalWriters" /\ author = "guest"))
  /\ phase' = "done" /\ UNCHANGED <<action, source, author, decisionAuthor, applied, status>>

Decide ==
  /\ phase = "applied" /\ status = "pending"
  /\ decisionAuthor' \in {"guest", "writer", "admin"}
  /\ IF decisionAuthor' = "admin" THEN status' \in {"approved", "denied"} ELSE status' = status
  /\ phase' = "done" /\ UNCHANGED <<action, source, author, applied>>

Done ==
  /\ (phase = "done" \/ (phase = "applied" /\ status = "absent"))
  /\ UNCHANGED vars
Next == Stage \/ Apply \/ Reject \/ Decide \/ Done

SameSignedFact == applied => source = "sameFact"
WritersNotAnyone == (applied /\ action = "signalWriters") => author # "guest"
AdministratorDecision == status \in {"approved", "denied"} => decisionAuthor = "admin"
====
