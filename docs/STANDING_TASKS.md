# Standing tasks

A member of a log can have a program run again and again by other members, while their own device is off. It is a run like those of [VERIFIABLE_COMPUTING.md](VERIFIABLE_COMPUTING.md) §8, asked for once. The record of a task is `@chronolog/derivations/standing`'s, and the log's side is Chronolog's program `tasks` (its `docs/PRIVATE_COMPUTE_PHASE2-4.md` §4).

```
chronolog every 1h ./watch.wasm --in portfolio.bin --on bob --standby carol --session host.mjs   # answers with the task's id
chronolog every fetch <task id> --session host.mjs                                               # what it has brought so far
chronolog every end <task id> --session host.mjs
chronolog serve --executor --session host.mjs                                                    # bob and carol: runs tasks beside single runs
```

It goes on for 30 days unless `--for` says otherwise, a year at most. `--carry` lets each run go on from the one before.

## Who can read it

Program, arguments and input are sealed once, to the executor and everybody who stands by. The command shows this before it sends anything, with `--yes` too:

| Who | Sees |
|---|---|
| The executor and each standby | the input now, and every output. They could also run the program at other times, for as long as they like |
| Every reader of the log | that you asked them, how often it runs, and when each of them did something, by the hour. Not of which task an output is, and its length only up to the next power of two |
| Whoever runs the log's service | that, and the network address, unless the session goes through a relay |

Nobody else checks the results. Whoever can read the input can run a slot again and compare.

## What the program finds

| Place | What |
|---|---|
| `/pkg/slot/slot.json` | `{ "n": 3, "due": 1800000000000, "rows": [] }` |
| `/pkg/slot/carry` | with `--carry`: what the last run wrote to `/mnt/carry`. Not there the first time |

Its clock stands at `due`, and its random numbers follow from the slot. So whoever runs the slot again gets the same. Of what it writes to `/mnt` only `carry` is passed on. A run that writes so many files that they are kept as one tree can't pass on its `carry`, and fails.

## When something happens

Time goes in periods, an hour each unless the log's program is set up otherwise.

- A run is due at `first + n · every`. Once its period is over, the executor writes one entry for all tasks it serves, the **beat**: a hash for each run, and the sealed outputs in one file. An output like the one before is left out. Where nothing was due, nothing is written.
- So an output can be fetched after up to an hour, and a little later with a log whose entries take long to get final.
- **Who stands by steps in** if the log has no beat of the one before. They look one to one and a half periods after it was due, once the log is final up to then, run it, and say so in their own next beat.
- **What was missed is not made up for.** A device that was off runs the newest slot of each task when it comes back, if its beat can still be in time: the log takes a beat in the next period alone. One that comes too late is refused. `serve` says so, and nobody gets those outputs.
- A run that fails for a reason of the device is tried three times. The others don't wait for it beyond the end of their period, but for one that is still running.
- The log keeps 256 beats of an executor, ten days of hours. **Fetch more often than that, or what is older can't be found any more.**

## What is kept on disk

The owner's device keeps the key of each task in `.chronolog/tasks`. Without it nobody there can read what comes back. `serve` keeps in its store the keys of the tasks it serves, results that wait for their beat, and beats that aren't final in the log. Each is on disk before the next step is taken. So after a crash nothing that was kept is run again, and a beat is said again with the same bytes. One `serve` to a store: two could say two things of one slot.

What is done next, and when to look again, is decided by the functions in `packages/wasm-os/src/task-step.ts`. Two models run these very functions in every order of events up to a bound, with crashes and lost entries (`verification/tla/TaskRunner*.tla.ts`, `tests/task-model.test.ts`). The models know nothing of what a beat's file says or how the disk works. `tests/task-runner.test.ts` is about that.

## The session

`openSession` returns the log's program beside the session:

```ts
import { tasksProgram } from '…/task-runner.ts'

return { app, tasks: tasksProgram(app, { topic: 'tasks', beatMs: 3_600_000, rootOf }), close: () => app.close() }
```

`beatMs` has to be that of the program's config. `rootOf` gives the root of a list of hashes by Chronolog's state tree (`list_root` of `rust/core/tree`, over each hash as a value), which no npm package gives yet. Without `tasks` the command `every` refuses, and `serve` runs single runs only.

## The file of a beat

```text
'chronolog-task-beat/v1' ‖ 0 ‖ u32 count ‖ count leaves of 32 bytes, ascending ‖ outputs in the order of their hashes
output = 1 byte k ‖ 2^k bytes: u32 length, hidden ‖ the sealed output ‖ random bytes        k ≥ 8
hidden: XOR with the first 4 bytes of sha256('chronolog-task-place/v1' ‖ 0 ‖ salt of the slot)
```

So its owner finds an output by the slot's salt, and the length isn't told to others. The owner works out each leaf again, and the command lists under `astray` each output that no leaf fits.

## What it doesn't do yet

- Pay or act: `--may-pay` and `--at-most` are refused.
- Run when a row changes, read rows of other domains, or ask the network. `serve` leaves such tasks alone and says so once.
- Question an executor about a slot that is missing (the program's `question` and `answer`).
