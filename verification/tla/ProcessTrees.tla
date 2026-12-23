---- MODULE ProcessTrees ----
\* Two root bindings and a fork. A request may try either destination.
VARIABLES first, second, child
vars == <<first, second, child>>
Init == first = 0 /\ second = 0 /\ child = FALSE
SpawnA ==
  /\ first = 0 /\ first' = 1
  /\ UNCHANGED <<second, child>>
SpawnB ==
  /\ second = 0 /\ second' = 2
  /\ UNCHANGED <<first, child>>
Redirect ==
  /\ second = 0 /\ second' = 0
  /\ UNCHANGED <<first, child>>
ForkA ==
  /\ first = 1 /\ child' = TRUE
  /\ UNCHANGED <<first, second>>
Next == SpawnA \/ SpawnB \/ Redirect \/ ForkA \/ UNCHANGED vars
OwnRoot == first \in {0, 1} /\ second \in {0, 2}
ParentPresent == child => first = 1
====
