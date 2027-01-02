# Standing tasks

A member of a log can have a program run again and again by other members, while their own device is off. It is a run like those of [VERIFIABLE_COMPUTING.md](VERIFIABLE_COMPUTING.md) §8, asked for once. The record of a task is `@chronolog/derivations/standing`'s, and the log's side is Chronolog's program `tasks` (its `docs/PRIVATE_COMPUTE_PHASE2-4.md` §4).

```
chronolog every 1h ./watch.wasm --in portfolio.bin --on bob --standby carol --session host.mjs   # answers with the task's id
chronolog every change ./quote.wasm --row '["topic","prices","tea"]' --on bob --session host.mjs      # when that row has another value
chronolog every fetch <task id> --session host.mjs                                               # what it has brought so far
chronolog every end <task id> --session host.mjs
chronolog serve --executor --session host.mjs                                                    # bob and carol: runs tasks beside single runs
```

It goes on for 30 days unless `--for` says otherwise, a year at most. `--carry` lets each run go on from the one before. With `--ask` it can ask a model or another service: [MODEL_RECEIPTS.md](MODEL_RECEIPTS.md) says who sees that and what it can cost.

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

- A run is due at `first + n · every`. What is due at the very moment in which the task begins is none of it. Once its period is over, the executor writes one entry for all tasks it serves, the **beat**: a hash for each run, and the sealed outputs in one file. An output like the one before is left out. Where nothing was due, nothing is written.
- So an output can be fetched after up to an hour, and a little later with a log whose entries take long to get final.
- **Who stands by steps in** if the log has no beat of the one before. They look one to one and a half periods after it was due, once the log is final up to then, run it, and say so in their own next beat. Where nobody writes no time is closed, so they ask those who vote to close it.
- **What was missed is not made up for.** A device that was off runs the newest slot of each task when it comes back, if its beat can still be in time: the log takes a beat in the next period alone. One that comes too late is refused. `serve` says so, and nobody gets those outputs.
- A run that fails for a reason of the device is tried three times. The others don't wait for it beyond the end of their period, but for one that is still running.
- The log keeps 256 beats of an executor, ten days of hours. **Fetch more often than that, or what is older can't be found any more.**

## When a row changes

`every change` runs the program when a row of a log's state has another value. `--row` is the row's path from the top of `--domain` (`/` unless said otherwise), `--log` another log than this one, and `--limit 24/1d` how often it may run: 24 times a day, unless said otherwise.

- **Somebody who signs states of that log has to be online,** normally one of its administrators. The program goes by states that they signed, and nobody else can show one.
- The executor looks once a minute and shows the log the signed row. The first value is what the task starts from, and each other one that is shown is a run. What came and went between two looks is not seen.
- Who stands by shows it only if the log doesn't have it after `graceMs`, and as much later for each seat before them.
- `due` is the time of the signed state. Whose turn it is and which beat it goes in counts from when the change was shown.
- It has to be a plain value: a number, a text, bytes, or that there is none. Of a map or a list only the number of entries is seen, and of a number its whole part.
- For a row of another log every seat needs that log open too (`logs` below). `serve` says so once and leaves the task alone where it isn't. The run isn't given the value.

## What is kept on disk

The owner's device keeps the key of each task in `.chronolog/tasks`. Without it nobody there can read what comes back. `serve` keeps in its store the keys of the tasks it serves, what a run has asked outside and got, results that wait for their beat, and beats that aren't final in the log. Each is on disk before the next step is taken. So after a crash nothing that was kept is run again, and a beat is said again with the same bytes. One `serve` to a store: two could say two things of one slot.

What is done next, and when to look again, is decided by the functions in `packages/wasm-os/src/task-step.ts`. Five models run these very functions in every order of events up to a bound: one seat with crashes and lost entries, its timer, a standby in a log in which nobody writes, two seats that watch a row, and a run that asks the outside (`verification/tla/TaskRunner*.tla.ts`, `tests/task-model.test.ts`). The models know nothing of what a beat's file says or how the disk works. `tests/task-runner.test.ts` is about that, over a log in memory, and `tests/task-program.test.ts` runs it with Chronolog's program in a real log.

## The session

`openSession` says that the log has the program:

```ts
return { app, tasks: {}, close: () => app.close() }
```

`tasks` can name the `topic`, if that isn't called `tasks`, `logs`: open sessions of other logs whose rows tasks go by, and `outside`: what tasks that run here may ask ([MODEL_RECEIPTS.md](MODEL_RECEIPTS.md)). How long a period is stands in the program's config. Without `tasks` the command `every` refuses, and `serve` runs single runs only.

## The file of a beat

```text
'chronolog-task-beat/v1' ‖ 0 ‖ u32 count ‖ count leaves of 32 bytes, ascending ‖ outputs in the order of their hashes
output = 1 byte k ‖ 2^k bytes: u32 length, hidden ‖ the sealed output ‖ random bytes        k ≥ 8
hidden: XOR with the first 4 bytes of sha256('chronolog-task-place/v1' ‖ 0 ‖ salt of the slot)
```

So its owner finds an output by the slot's salt, and the length isn't told to others. The owner works out each leaf again, and the command lists under `astray` each output that no leaf fits.

## What it doesn't do yet

- Pay or act: `--may-pay` and `--at-most` are refused.
- Give a run rows as they stood when it was due. `serve` leaves such tasks alone and says so once.
- Question an executor about a slot that is missing (the program's `question` and `answer`).
