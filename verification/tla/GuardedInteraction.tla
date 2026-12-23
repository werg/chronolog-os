---- MODULE GuardedInteraction ----
\* A single frozen operation with three guest input boundaries. Peers
\* observe its file and exit together. A lost reply leaves the ID pending.
VARIABLES phase, conflict, unrelated, wrote, exited, ran, seen
vars == <<phase, conflict, unrelated, wrote, exited, ran, seen>>
Init ==
  /\ phase = "pending" /\ conflict = "none" /\ unrelated = FALSE
  /\ wrote = FALSE /\ exited = FALSE /\ ran = FALSE /\ seen = FALSE
Move ==
  /\ phase = "pending" /\ conflict = "none"
  /\ conflict' \in {"process", "prompt", "target", "file", "effect"}
  /\ UNCHANGED <<phase, unrelated, wrote, exited, ran, seen>>
Other ==
  /\ ~unrelated /\ unrelated' = TRUE
  /\ UNCHANGED <<phase, conflict, wrote, exited, ran, seen>>
Apply ==
  /\ phase = "pending"
  /\ phase' = IF conflict = "none" THEN "local" ELSE "refused"
  /\ exited' = (phase' = "local")
  /\ wrote' = exited'
  /\ UNCHANGED <<conflict, unrelated, ran, seen>>
RunDependent ==
  /\ ~ran /\ phase \in {"local", "published"}
  /\ ran' = TRUE
  /\ UNCHANGED <<phase, conflict, unrelated, wrote, exited, seen>>
Publish ==
  /\ phase = "local" /\ phase' = "published"
  /\ UNCHANGED <<conflict, unrelated, wrote, exited, ran, seen>>
Observe ==
  /\ phase = "published" /\ seen' = TRUE
  /\ UNCHANGED <<phase, conflict, unrelated, wrote, exited, ran>>
Next == Move \/ Other \/ Apply \/ RunDependent \/ Publish \/ Observe \/ UNCHANGED vars
Atomic == wrote = exited
NoStale == exited => conflict = "none"
Independent == phase = "refused" => conflict # "none"
Causal == ran => exited
Visible == seen => phase = "published"
====
