---- MODULE QuantumDispute ----
\* packages/wasm-os/src/verifiable-dispute.ts
\* Bounded O(log N) quantum-bisection dispute state machine over a 4-step trace
\* (lo = 0, hi = 4). Both parties agree at step 0 and disagree at step 4. A
\* single corruption point faultStep \in 1..4 separates the honest trace from
\* the faulty party's trace: before faultStep both traces agree, and at or
\* after faultStep they diverge. At each round the defender posts the midpoint
\* commitment and the challenger narrows the window to the left or right half
\* until hi - lo = 1, where leaf adjudication resolves step hi in favor of the
\* honest party. Either party may time out on its turn.
EXTENDS Naturals
VARIABLES lo, hi, turn, midPosted, midAgreed, winner, timedOut, faultyParty, faultStep, rounds
vars == <<lo, hi, turn, midPosted, midAgreed, winner, timedOut, faultyParty, faultStep, rounds>>

Mid == (lo + hi) \div 2

Init ==
  /\ lo = 0 /\ hi = 4 /\ turn = "defender"
  /\ midPosted = FALSE /\ midAgreed = FALSE
  /\ winner = "none" /\ timedOut = FALSE
  /\ faultyParty \in {"defender", "challenger"}
  /\ faultStep \in 1..4
  /\ rounds = 0

DefenderPostMid ==
  /\ turn = "defender" /\ lo + 1 < hi /\ ~midPosted
  /\ midPosted' = TRUE
  /\ midAgreed' = (Mid < faultStep)
  /\ turn' = "challenger"
  /\ UNCHANGED <<lo, hi, winner, timedOut, faultyParty, faultStep, rounds>>

ChallengerPickLeft ==
  /\ turn = "challenger" /\ midPosted /\ ~midAgreed
  /\ hi' = Mid
  /\ rounds' = rounds + 1
  /\ midPosted' = FALSE /\ midAgreed' = FALSE
  /\ turn' = IF Mid - lo = 1 THEN "leaf" ELSE "defender"
  /\ UNCHANGED <<lo, winner, timedOut, faultyParty, faultStep>>

ChallengerPickRight ==
  /\ turn = "challenger" /\ midPosted /\ midAgreed
  /\ lo' = Mid
  /\ rounds' = rounds + 1
  /\ midPosted' = FALSE /\ midAgreed' = FALSE
  /\ turn' = IF hi - Mid = 1 THEN "leaf" ELSE "defender"
  /\ UNCHANGED <<hi, winner, timedOut, faultyParty, faultStep>>

ResolveLeaf ==
  /\ turn = "leaf" /\ hi - lo = 1
  /\ winner' = IF faultyParty = "defender" THEN "challenger" ELSE "defender"
  /\ turn' = "resolved"
  /\ UNCHANGED <<lo, hi, midPosted, midAgreed, timedOut, faultyParty, faultStep, rounds>>

TimeoutDefender ==
  /\ turn = "defender"
  /\ winner' = "challenger"
  /\ timedOut' = TRUE
  /\ turn' = "resolved"
  /\ UNCHANGED <<lo, hi, midPosted, midAgreed, faultyParty, faultStep, rounds>>

TimeoutChallenger ==
  /\ turn = "challenger"
  /\ winner' = "defender"
  /\ timedOut' = TRUE
  /\ turn' = "resolved"
  /\ UNCHANGED <<lo, hi, midPosted, midAgreed, faultyParty, faultStep, rounds>>

Done ==
  /\ turn = "resolved"
  /\ UNCHANGED vars

Next ==
  \/ DefenderPostMid
  \/ ChallengerPickLeft
  \/ ChallengerPickRight
  \/ ResolveLeaf
  \/ TimeoutDefender
  \/ TimeoutChallenger
  \/ Done

TypeOK ==
  /\ lo \in 0..4
  /\ hi \in 0..4
  /\ turn \in {"defender", "challenger", "leaf", "resolved"}
  /\ midPosted \in BOOLEAN
  /\ midAgreed \in BOOLEAN
  /\ winner \in {"none", "defender", "challenger"}
  /\ timedOut \in BOOLEAN
  /\ faultyParty \in {"defender", "challenger"}
  /\ faultStep \in 1..4
  /\ rounds \in 0..4

WindowValid == 0 <= lo /\ lo < hi /\ hi <= 4
FaultBracketed == lo < faultStep /\ faultStep <= hi
LogBound == rounds <= 2
HonestNeverLosesAtLeaf ==
  (turn = "resolved" /\ ~timedOut) => (winner # faultyParty /\ hi = faultStep)
====
