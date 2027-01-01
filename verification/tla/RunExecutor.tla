---- MODULE RunExecutor ----
\* One ask, and the executor or checker that it is for. What they do next is not written here: Then, Does and Phase are
\* tables of what `step` of packages/wasm-os/src/executor-step.ts answers. This module is the world around it: the desk, the
\* sandbox, the disk, answers that get lost, crashes and the clock.
EXTENDS Naturals, FiniteSets
CONSTANTS Then(_, _, _), Does(_, _, _), Phase(_), DeskWaits
VARIABLES
  role,    \* "executor" or "checker"
  opens,   \* whether what it was given opens to the work
  state,   \* of `step`, by name
  todo,    \* the effect that is not answered yet
  disk,    \* the word on disk
  said,    \* all words that were ever sent
  ran,     \* whether the sandbox ran this request to its end
  desk,    \* "asked", "final", and "closed" once a word of ours arrived in time
  now,     \* "before" or "past" the deadline
  trouble  \* lost answers, failed writes and crashes so far
vars == <<role, opens, state, todo, disk, said, ran, desk, now, trouble>>
MaxTrouble == 2

Words == {"claim", "wrong", "unopened", "busy", "incomplete"}
AskedWith(w) ==
  CASE w = "none" -> "asked none" [] w = "claim" -> "asked claim" [] w = "wrong" -> "asked wrong"
    [] w = "unopened" -> "asked unopened" [] w = "busy" -> "asked busy" [] w = "incomplete" -> "asked incomplete"
KeepOf(w) ==
  CASE w = "claim" -> "keep claim" [] w = "wrong" -> "keep wrong" [] w = "unopened" -> "keep unopened"
    [] w = "busy" -> "keep busy" [] w = "incomplete" -> "keep incomplete"
SendOf(w) ==
  CASE w = "claim" -> "send claim" [] w = "wrong" -> "send wrong" [] w = "unopened" -> "send unopened"
    [] w = "busy" -> "send busy" [] w = "incomplete" -> "send incomplete"

Init ==
  /\ role \in {"executor", "checker"}
  \* What an executor can't open it refuses like anything else that fails
  /\ opens \in (IF role = "checker" THEN BOOLEAN ELSE {TRUE})
  /\ state = "idle" /\ todo = "none" /\ disk = "none" /\ said = {} /\ ran = FALSE
  /\ desk = "asked" /\ now = "before" /\ trouble = 0

\* An event comes. `left` is what stays to be done where it brings nothing new.
Step(event, left) ==
  /\ state' = Then(role, state, event)
  /\ todo' = IF Does(role, state, event) = "none" THEN left ELSE Does(role, state, event)

Final == desk = "asked" /\ desk' = "final" /\ UNCHANGED <<role, opens, state, todo, disk, said, ran, now, trouble>>

\* The desk shows it: again and again, as long as it is open
Show ==
  /\ desk = "final" \/ (desk = "asked" /\ ~DeskWaits)
  /\ Step(AskedWith(disk), todo)
  /\ UNCHANGED <<role, opens, disk, said, ran, desk, now, trouble>>

RanOwn ==
  /\ todo = "run" /\ opens /\ ran' = TRUE /\ Step("ran own", "none")
  /\ UNCHANGED <<role, opens, disk, said, desk, now, trouble>>
Unopened ==
  /\ todo = "run" /\ ~opens /\ Step("unopened", "none")
  /\ UNCHANGED <<role, opens, disk, said, ran, desk, now, trouble>>
\* Content is missing, or it took too much memory or time: that can be so once, and not the next time
Failed ==
  /\ todo = "run" /\ Step("failed", "none")
  /\ UNCHANGED <<role, opens, disk, said, ran, desk, now, trouble>>
Hitch ==
  /\ todo = "run" /\ Step("hitch", "none")
  /\ UNCHANGED <<role, opens, disk, said, ran, desk, now, trouble>>
\* An answer about another request comes in between
Stray ==
  /\ todo = "run" /\ Step("ran other", todo)
  /\ UNCHANGED <<role, opens, disk, said, ran, desk, now, trouble>>

Keep ==
  /\ \E w \in Words : todo = KeepOf(w) /\ disk' = w /\ Step("kept", "none")
  /\ UNCHANGED <<role, opens, said, ran, desk, now, trouble>>
\* It may be on disk all the same
KeepFails ==
  /\ trouble < MaxTrouble /\ trouble' = trouble + 1
  /\ \E w \in Words : todo = KeepOf(w) /\ disk' \in {disk, w} /\ Step("unkept", "none")
  /\ UNCHANGED <<role, opens, said, ran, desk, now>>

Arrived == IF desk = "final" /\ now = "before" THEN "closed" ELSE desk
Send ==
  /\ \E w \in Words : todo = SendOf(w) /\ said' = said \cup {w} /\ Step("sent", "none")
  /\ desk' = Arrived
  /\ UNCHANGED <<role, opens, disk, ran, now, trouble>>
\* The word or the answer to it is lost: nobody here can tell which
SendFails ==
  /\ trouble < MaxTrouble /\ trouble' = trouble + 1
  /\ \E w \in Words : todo = SendOf(w) /\ said' = said \cup {w} /\ Step("unsent", "none")
  /\ desk' \in {desk, Arrived}
  /\ UNCHANGED <<role, opens, disk, ran, now>>

\* All but the disk is forgotten. With KeepFails and SendFails before it, also in the middle of a write or an answer
Crash ==
  /\ trouble < MaxTrouble /\ trouble' = trouble + 1
  /\ state # "idle" /\ state' = "idle" /\ todo' = "none"
  /\ UNCHANGED <<role, opens, disk, said, ran, desk, now>>

Tick == now = "before" /\ now' = "past" /\ UNCHANGED <<role, opens, state, todo, disk, said, ran, desk, trouble>>
Past ==
  /\ now = "past" /\ Phase(state) # "over" /\ Step("past", "none")
  /\ UNCHANGED <<role, opens, disk, said, ran, desk, now, trouble>>
Done == Phase(state) = "over" /\ UNCHANGED vars

Next ==
  \/ Final \/ Show \/ RanOwn \/ Unopened \/ Failed \/ Hitch \/ Stray \/ Keep \/ KeepFails
  \/ Send \/ SendFails \/ Crash \/ Tick \/ Past \/ Done

\* Time may stand still, so what has to come to pass does so without the deadline
Run == RanOwn \/ Unopened \/ Failed \/ Hitch
Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Final) /\ WF_vars(Show) /\ WF_vars(Run) /\ WF_vars(Keep) /\ WF_vars(Send) /\ WF_vars(Past)

\* Never two different words: no second claim that is another one, and none after a refusal
OneWord == Cardinality(said) <= 1
\* A claim is what the sandbox gave for this very request
OwnRun == "wrong" \notin said /\ ("claim" \in said => ran)
BeginsWhenFinal == desk = "asked" => Phase(state) \in {"idle", "over"}
\* A checker reports what it ran, or that it was given nothing to run. Of all else it says nothing
CheckerKnows == /\ role = "checker" => said \subseteq {"claim", "unopened"}
                /\ "unopened" \in said => role = "checker" /\ ~opens
\* An executor is not done before it has answered
Answers == role = "executor" /\ Phase(state) = "over" => said # {} \/ now = "past"

Ends == <>(desk = "closed" \/ now = "past" \/ (role = "checker" /\ Phase(state) = "over"))
PastIsOver == (now = "past") ~> (Phase(state) = "over")
====
