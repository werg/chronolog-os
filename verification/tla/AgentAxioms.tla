---- MODULE AgentAxioms ----
\* packages/wasm-os/src/verifiable-agents.ts
\* Bounded model of Live On-Log Agent Axiom enforcement and live governance
\* upgrades. Version 1 sets maxSpend = 4 and coApproveAbove = 2; a live
\* governance upgrade to version 2 tightens the policy to maxSpend = 2 and
\* coApproveAbove = 1. Small actions satisfy s <= coApproveAbove; larger
\* actions (s > coApproveAbove) require verified ML-DSA-65 quorum or zk-seat
\* co-approval. Any action violating the active axiom caps is refused before
\* committing. If version 2 tightens maxSpend below what was already spent
\* under version 1, no further spend can commit under version 2.
EXTENDS Naturals
VARIABLES axiomVersion, maxSpend, coApproveAbove, epochSpend, spentUnderV2, committedActions, violationCommitted, halted
vars == <<axiomVersion, maxSpend, coApproveAbove, epochSpend, spentUnderV2, committedActions, violationCommitted, halted>>

Init ==
  /\ axiomVersion = 1
  /\ maxSpend = 4
  /\ coApproveAbove = 2
  /\ epochSpend = 0
  /\ spentUnderV2 = 0
  /\ committedActions = 0
  /\ violationCommitted = FALSE
  /\ halted = FALSE

CommitSmallAction ==
  /\ ~halted /\ committedActions < 3
  /\ \E s \in 1..2 :
       /\ epochSpend + s <= maxSpend
       /\ s <= coApproveAbove
       /\ epochSpend' = epochSpend + s
       /\ spentUnderV2' = IF axiomVersion = 2 THEN spentUnderV2 + s ELSE spentUnderV2
       /\ committedActions' = committedActions + 1
       /\ violationCommitted' = (violationCommitted \/ epochSpend + s > maxSpend \/ s > coApproveAbove \/ halted)
  /\ UNCHANGED <<axiomVersion, maxSpend, coApproveAbove, halted>>

CommitCoApprovedAction ==
  /\ ~halted /\ committedActions < 3
  /\ \E s \in 2..3 :
       /\ s > coApproveAbove
       /\ epochSpend + s <= maxSpend
       /\ epochSpend' = epochSpend + s
       /\ spentUnderV2' = IF axiomVersion = 2 THEN spentUnderV2 + s ELSE spentUnderV2
       /\ committedActions' = committedActions + 1
       /\ violationCommitted' = (violationCommitted \/ epochSpend + s > maxSpend \/ s <= coApproveAbove \/ halted)
  /\ UNCHANGED <<axiomVersion, maxSpend, coApproveAbove, halted>>

GovernanceUpgradeTighten ==
  /\ axiomVersion = 1 /\ ~halted
  /\ axiomVersion' = 2
  /\ maxSpend' = 2
  /\ coApproveAbove' = 1
  /\ UNCHANGED <<epochSpend, spentUnderV2, committedActions, violationCommitted, halted>>

GovernanceHalt ==
  /\ ~halted
  /\ halted' = TRUE
  /\ UNCHANGED <<axiomVersion, maxSpend, coApproveAbove, epochSpend, spentUnderV2, committedActions, violationCommitted>>

Done ==
  /\ (halted \/ committedActions = 3 \/ epochSpend >= maxSpend)
  /\ UNCHANGED vars

Next ==
  \/ CommitSmallAction
  \/ CommitCoApprovedAction
  \/ GovernanceUpgradeTighten
  \/ GovernanceHalt
  \/ Done

TypeOK ==
  /\ axiomVersion \in 1..2
  /\ maxSpend \in {2, 4}
  /\ coApproveAbove \in {1, 2}
  /\ epochSpend \in 0..4
  /\ spentUnderV2 \in 0..2
  /\ committedActions \in 0..3
  /\ violationCommitted \in BOOLEAN
  /\ halted \in BOOLEAN

EpochSpendBounded ==
  /\ epochSpend <= 4
  /\ (axiomVersion = 1 => epochSpend <= 4 /\ spentUnderV2 = 0)
  /\ spentUnderV2 <= 2
  /\ (spentUnderV2 > 0 => epochSpend <= 2)

NoViolationEverCommitted == ~violationCommitted

MonotonicVersion ==
  /\ axiomVersion \in {1, 2}
  /\ (axiomVersion = 1 => maxSpend = 4 /\ coApproveAbove = 2)
  /\ (axiomVersion = 2 => maxSpend = 2 /\ coApproveAbove = 1)
====
