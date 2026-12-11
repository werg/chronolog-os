---- MODULE NativeReentry ----
\* experiments/linux-reentry/kernel-reentry-topic.mjs, kernel-auto-host.mjs
\* One approved chain of at most three edges. Identity of a cut is its index
\* on this chain. Execution, CAS content and the initial anchor are trusted.
EXTENDS Naturals
VARIABLES finish, head, charged, fence, receipt, phase, base, cursor, work, bound
vars == <<finish, head, charged, fence, receipt, phase, base, cursor, work, bound>>
Open == 4
Live == head < finish /\ fence = Open
Idle ==
  /\ phase = "idle" /\ base = 0 /\ cursor = 0 /\ work = 0 /\ bound = TRUE

Reset ==
  /\ phase' = "idle" /\ base' = 0 /\ cursor' = 0 /\ work' = 0 /\ bound' = TRUE

Init ==
  /\ finish \in {2, 3} \* early termination or the planned horizon
  /\ head = 0 /\ charged = 0 /\ fence = Open /\ receipt = 0
  /\ Idle

\* A worker derives one or more edges privately. An interrupted worker
\* can resume only when the checkpoint is bound to the approved request.
Start ==
  /\ Live /\ Idle
  /\ phase' = "running" /\ base' = head /\ cursor' = head
  /\ UNCHANGED <<finish, head, charged, fence, receipt, work, bound>>
Advance ==
  /\ phase = "running" /\ cursor < finish
  /\ cursor' = cursor + 1 /\ work' = work + 1
  /\ UNCHANGED <<finish, head, charged, fence, receipt, phase, base, bound>>
Interrupt ==
  /\ phase = "running"
  /\ phase' = "paused" /\ bound' \in BOOLEAN
  /\ UNCHANGED <<finish, head, charged, fence, receipt, base, cursor, work>>
Restore ==
  /\ phase = "paused" /\ bound
  /\ phase' = "running" /\ work' = work
  /\ UNCHANGED <<finish, head, charged, fence, receipt, base, cursor, bound>>
Discard ==
  /\ phase # "idle" /\ Reset
  /\ UNCHANGED <<finish, head, charged, fence, receipt>>

\* A competing worker may publish a successor while the first is suspended.
\* Only adopted work is charged here, in units of logical transitions.
Publish ==
  /\ phase = "running" /\ cursor > base
  /\ head = base /\ fence = Open
  /\ head' = cursor /\ charged' = charged + work
  /\ receipt' = IF cursor = finish THEN cursor ELSE 0
  /\ Reset /\ UNCHANGED <<finish, fence>>
Compete ==
  /\ Live
  /\ head' = head + 1 /\ charged' = charged + 1
  /\ receipt' = IF head + 1 = finish THEN finish ELSE 0
  /\ UNCHANGED <<finish, fence, phase, base, cursor, work, bound>>
Cancel ==
  /\ Live
  /\ \E predecessor \in 0..head :
       /\ predecessor = head
       /\ fence' = predecessor
  /\ UNCHANGED <<finish, head, charged, receipt, phase, base, cursor, work, bound>>
Done == ~Live /\ Idle /\ UNCHANGED vars
Next == Start \/ Advance \/ Interrupt \/ Restore \/ Discard \/ Publish \/ Compete \/ Cancel \/ Done

BoundCheckpoint == phase = "running" => bound
ResumePreservesWork == base + work = cursor
CancellationFencesWorkers == fence = Open \/ (head = fence /\ receipt = 0)
ExactlyOneChargePerEdge == charged = head
CompletionAtEnd == receipt = (IF head = finish THEN finish ELSE 0)
====
