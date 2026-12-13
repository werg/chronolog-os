---- MODULE SignedOsServices ----
\* packages/wasm-os/src/{staged-topic,os-services-topic,os-topic,accounts}.mjs
\* Bound: one staged effect. A staged sudo request is then voted on by three
\* accounts (the requester's ballot counts yes) with a quorum of two, while the
\* clock passes the voting deadline and the end of the execution window. The
\* signed fact either applies its effect or rejects the whole batch, so a
\* rejected root run changes nothing and is not modelled. Signature checking
\* and log admission precede the reducer; file contents carry neither.
EXTENDS Naturals
Voters == {"requester", "v1", "v2"}
Quorum == 2
VARIABLES phase, action, source, author, applied, status, voted, yes, no, clock, lateBallot, executions, executor, mismatch
vars == <<phase, action, source, author, applied, status, voted, yes, no, clock, lateBallot, executions, executor, mismatch>>
sudoVars == <<voted, yes, no, clock, lateBallot, executions, executor, mismatch>>

Init ==
  /\ phase = "new" /\ action = "none" /\ source = "none" /\ author = "none" /\ applied = FALSE /\ status = "absent"
  /\ voted = {} /\ yes = 0 /\ no = 0 /\ clock = "open" /\ lateBallot = FALSE
  /\ executions = 0 /\ executor = "none" /\ mismatch = FALSE

Stage ==
  /\ phase = "new" /\ phase' = "staged"
  /\ action' \in {"mail", "sudo", "signalWriters", "signalAnyone"}
  /\ source' \in {"sameFact", "staleFact", "vfsFile"}
  /\ author' \in {"guest", "writer", "admin"}
  /\ UNCHANGED <<applied, status, sudoVars>>

Apply ==
  /\ phase = "staged" /\ source = "sameFact"
  /\ (action # "signalWriters" \/ author # "guest")
  /\ phase' = "applied" /\ applied' = TRUE
  /\ status' = IF action = "sudo" THEN "voting" ELSE "absent"
  /\ voted' = IF action = "sudo" THEN {"requester"} ELSE {}
  /\ yes' = IF action = "sudo" THEN 1 ELSE 0
  /\ UNCHANGED <<action, source, author, no, clock, lateBallot, executions, executor, mismatch>>

Reject ==
  /\ phase = "staged" /\ (source # "sameFact" \/ (action = "signalWriters" /\ author = "guest"))
  /\ phase' = "done" /\ UNCHANGED <<action, source, author, applied, status, sudoVars>>

\* One ballot per account, before the deadline, while the vote is open.
Vote ==
  /\ phase = "applied" /\ status = "voting" /\ clock = "open"
  /\ \E v \in Voters \ voted, approve \in BOOLEAN :
       /\ voted' = voted \cup {v}
       /\ yes' = IF approve THEN yes + 1 ELSE yes
       /\ no' = IF approve THEN no ELSE no + 1
       /\ status' = IF yes' >= Quorum THEN "approved" ELSE IF no' >= Quorum THEN "denied" ELSE "voting"
       /\ lateBallot' = (clock # "open")
  /\ UNCHANGED <<phase, action, source, author, applied, clock, executions, executor, mismatch>>

Tick ==
  /\ phase = "applied" /\ status # "absent" /\ clock # "stale"
  /\ clock' = IF clock = "open" THEN "closed" ELSE "stale"
  /\ UNCHANGED <<phase, action, source, author, applied, status, voted, yes, no, lateBallot, executions, executor, mismatch>>

\* The root run and its sudo `execute` commit together or not at all.
Execute ==
  /\ phase = "applied" /\ status = "approved" /\ executions < 1 /\ clock # "stale"
  /\ \E actor \in Voters, matches \in BOOLEAN :
       /\ actor = "requester" /\ matches
       /\ executor' = actor /\ mismatch' = ~matches
  /\ executions' = executions + 1
  /\ UNCHANGED <<phase, action, source, author, applied, status, voted, yes, no, clock, lateBallot>>

Done ==
  /\ (phase = "done" \/ (phase = "applied" /\ (status = "absent" \/ clock = "stale")))
  /\ UNCHANGED vars
Next == Stage \/ Apply \/ Reject \/ Vote \/ Tick \/ Execute \/ Done

SameSignedFact == applied => source = "sameFact"
WritersNotAnyone == (applied /\ action = "signalWriters") => author # "guest"
QuorumApproval == status = "approved" => yes >= Quorum
NoLateBallot == ~lateBallot
RootOnlyApproved == executions > 0 => status = "approved"
SingleRoot == executions <= 1
RootByRequester == executions > 0 => (executor = "requester" /\ ~mismatch)
====
