# Verifiable computing

What ran in an OS can be checked by somebody who wasn't there, and money, releases and agents can depend on it. This page says how, what is built, and what is not. It owns the formats named below.

## 1. One record, three ways to believe it

A run in Chronolog is a function: the same program with the same inputs gives the same output on every device. So all that anybody needs in order to check one is what went in. A **run record** (`chronolog-run-record/v1`, [run-record.ts](../packages/wasm-os/src/run-record.ts)) holds that and nothing else:

| Part | What it is |
|---|---|
| `fn` | the descriptor: the program, its packages and its limits, by hash |
| `inputs` | arguments, environment, working directory, standard input, the time and the run's id |
| `context` | the drive as it stood before (its root) and the accounts |
| `answers` | what other topics of the log answered to the program's queries |

The hash of the record is the **run id**. It leaves nothing open, so there is one right output for it. Whether somebody's output is that one can be found out in three ways:

| Way | What it takes | Whom one trusts |
|---|---|---|
| **Run it again** | the record with the content it reads, and the OS image | nobody |
| **A proof** | the record without the content, and a proof of the run ([ZK_PROCESSES.md](ZK_PROCESSES.md); only for some runs yet) | the proof system |
| **Checkers** | their signatures in a ledger that says how many are needed | that many of them |

All three speak about the same run id. A contract that pays for a result, a release that needs its build repeated and a person who looks into a run ask the same question, and any of the three can answer it.

```
chronolog run export <operation id> --session host.mjs --out run.json   # the record of a command, with what it read
chronolog run check run.json                                            # runs it again: confirmed, refuted or incomplete
chronolog zk prove --run run.json --out proof.json                      # proves that same run
chronolog zk verify proof.json --run run.json                           # whether the proof confirms the record
```

`incomplete` says which content is missing. Nothing is said about the run then, least of all that it is wrong.

**What a record doesn't say:** that the run belongs to a certain log, or that its drive was that log's drive. That is the log's to show, by its signed state (Chronolog's `docs/SHOWN.md`). Both together say: *this log's drive, through this program, became that*.

**What it gives away.** The arguments, the environment and each drive node the run read, with the names that stand beside them in the same node. Nothing that the run didn't look at. Whoever may not show that takes a proof.

## 2. Money

The money is in a [`chronolog-ledger`](https://github.com/werg/chronolog-ledger), a log's own domain or another log. The OS has no ledger of its own.

| | How |
|---|---|
| **Read** a balance, an entry or a contract's state | A run is *shown* rows of the ledger: the rows and the proof that its signers signed them come with the command, every device checks them before the program starts, and they are part of the run's inputs. So the run record has them |
| **Pay** | A program writes a request. The page shows it with the ledger's own review, made from the bytes that are signed, and the person signs with their key. Its own words are shown as its words. A program can also hold a key of its own and sign with it, without a request |
| **Pay without being asked each time** | The program's device gets a right in the person's account: up to so much a day, or only to these. The ledger enforces it |
| **Be paid for a result** | The checkers named in a contract run the record again and note what came out. The contract pays when enough of them noted the same |

A key that a program holds is as private as the place it lies in: in a private page or window only those with access can read it, and in a shared OS every member can, because files and memory are on the log.

### How a program reads the ledger

A program can't read outside its own domain, so it asks for the rows it needs and is started with them. In Python:

```python
import chronolog
paid = chronolog.shown('ledger', 'tree', account, asset)      # what stands at this path; None where nothing does
```

In a shell script it is `chronolog shown ledger '["tree", …]'`. Whoever runs the program says which domains it may be shown, and does nothing else:

```ts
await runOnOs(app, { name: 'dev', cmd: 'python3 report.py', shows: ['ledger'] })
```

- The first run asks and ends, on this device alone: nothing it did applies and nothing goes into the log. The next one has the rows in `CHRONOLOG_SHOWN`, which nobody but the log can set. A program may ask up to eight times, each time by what it found.
- Every device checks the rows before the program starts. Rows that no signer signed are refused, whatever the program would say (`shown:word`).
- Without `shows` a program is shown nothing. **What it is shown stands in the OS's domain from then on**, so `shows` can make rows of a private ledger readable to whoever reads the OS.
- `shows` can be a function `row => LogRef | null` instead, to show rows of another log.
- A row that nobody signed yet can't be shown (`OS_ROWS_UNAVAILABLE`), and one that was shown says how things stood under that root. A payment that must see the last state is for the ledger to check.
- A program in a terminal gets only the rows it was started with.

### How a program asks for a payment

It leaves a request in the topic `requests` (`bindOsServices(app, { requests: 'requests' })`), with a `kind` that says who understands the body:

```python
chronolog.topic_write('requests', 'request', {'kind': 'ledger.pay', 'body': {'to': shop, 'asset': coin, 'amount': '250'}})
```

A page reads `openRequests(app, { kind })`, makes a transaction of it, and shows its person the ledger's own review of that transaction. Then it records `sent` or `declined` with `answerRequest`. A program can leave requests and never answer them. The transaction carries the request's `once`, so a ledger carries out one request once at most, whoever sends it and however often, and none more than 14 days after it was made. Two equal requests are two. `sent` says that somebody signed it. That it went through is the ledger's to show.

The parts for this are Chronolog Ledger's, which says what the body of a `ledger.pay` means (its Spec 03 §5):

- **The page** calls `payAsked(ledger, window, request, key)` and gives its `note` to `answerRequest`.
- **The program** uses `chronolog_ledger.py`: `ask` leaves the request, and `paid` says from the row it was shown whether it was paid (`paid`), is `open`, or never will be (`other`). It compares the transaction in that row with the one it asked for. That a row is there says only that something was carried out under the id.

### How a contract relies on a run

The ledger's checkers are given `evaluateRuns(find)` as their `evaluate` (its `checkProcessResult`). A checker runs the record with that run id again and signs what came out, whatever its bundle claims: the exit code and the output's hash, 36 bytes. A checker that lacks the bundle or part of its content signs nothing. The contract reads the result once enough checkers signed the same.

**A payment and a change of the drive are two steps.** The ledger and the OS come to their decisions separately, and neither waits for the other. A request has an id that the ledger carries out once. The program sees that it is paid when it is shown the row that the payment left, and goes on from there.

## 3. Where something comes from

A file names the run that wrote it, that run's record names what it read, and so on back to what somebody uploaded or fetched. That is the file's **origin**. Nobody writes it down: it is worked out from the records, so it can't say anything else than what happened, and each step of it can be checked as in §1.

A release of a page or a package is a file like any other. Whoever installs it can ask for its origin to be checked before it is used, by one of the three ways.

## 4. Long jobs and disputes

A job that takes hours is a chain of steps, each a run with a record of its own: it starts from the memory image that the step before left. The steps' ids and what came of each are the leaves of one tree, and whoever says what came of the job signs that tree's root.

Somebody who doubts it runs the job and compares. The first leaf that differs is the step to ask about. Nobody has to search for it together with the other side, and only that one step has to be run again or proved to settle it. Who has put down money for being right, and who gets it, is for the ledger's contract (its Spec 07).

## 5. Agents

The sandbox is the limit. Inside it an agent may do anything, and there are no rules for agents of their own.

## 6. Evidence from outside

Two things can't be run again: what a web server answered, and what an enclave computed on data nobody else may see. For these there is evidence, and it is only worth what is checked in it: the manufacturer's signature chain on a real quote (Intel TDX, AMD SEV-SNP, AWS Nitro), or a real TLS session's proof. The OS accepts neither before it can check it down to the manufacturer's key or the server's certificate. Until then the receipt of a web request says who fetched it, and that is all it says.

## 7. What is built

| | State |
|---|---|
| Proofs of runs | built for programs that use only arguments, input and outputs ([ZK_PROCESSES.md](ZK_PROCESSES.md)); not for runs with files, so not for shell commands |
| Run records: export, running one again, proving one and checking it by a proof | built (§1); proving only where the run can be proved |
| Rows of a ledger, or of any other domain or log, for a command | built (§2); the helpers `chronolog.shown` and `chronolog shown` come with the next OS image |
| Requests of programs, with one id for "once"; a checker's evaluation of a run | built (§2) |
| The page's side with the ledger's client, its review and limits, and a package with the ledger's helpers for programs | §2: not built |
| Runs by somebody else, sealed to them, over a log | built (§8); paid ones, with checkers drawn by lot, are not |
| Origins | §3: the last command of a file is known ([provenance.ts](../packages/wasm-os/src/provenance.ts)); the chain is not built |
| Trees of steps | §4: not built |
| Quotes and TLS proofs | §6: not built |

## 8. Having a program run by somebody else

A member of a log can offer to run things, and another one can have a program run by them. The entries are those of Chronolog's `chronolog/builders` in the topic `builders`, bound like any other program.

```
chronolog serve --executor --session host.mjs                                   # offers to run things, and checks others'
chronolog run ./score.wasm --in data.csv                                        # runs it here
chronolog run ./score.wasm --in data.csv --on bob --session host.mjs            # has bob run it, sealed to them
chronolog run fetch <request id> --session host.mjs                             # its output, after this command was stopped
```

**A run is private or it isn't sent.** Program, arguments and input are sealed to the member named with `--on`, and the output comes back under the same key. `--public` is the only way around that, and a private log refuses it. If the named member isn't there, refuses or is late, the command ends with that: it asks nobody else, and it doesn't run the program here instead. `--on` takes a key id or an account id. A display name is not taken, since everybody chooses their own.

Before anything is sealed the command shows who will be able to read what, with `--yes` too:

| Who | Sees |
|---|---|
| The named member | everything. They could show it to others, and no key prevents that |
| Checkers, named in the log and with a key there | the same, once the asker disputes the result. Only those who were shown before sending get the key |
| Every reader of the log | who asked whom and when, the fuel, and how long input and output are |
| Whoever runs the log's service | that, and the network address, unless the session goes through a relay |

**A relay** is a setting of the session. Its `openSession` gives the connection the `fetch` of a client of `@chronolog/relay` and returns that client's `review` as `path`, which the command shows:

```ts
const relay = createRelayClient({ service, relays, path, verify })
const host = connectLogService(url, { fetch: relay.fetch, signals: false })
// … open the session over `host`
return { app, path: relay.review, close: () => app.close() }
```

With `--relay` the command refuses a session that returns no `path`. It believes what the session says of itself.

**How a wrong result shows.** With the chance `--check` (0.02 unless said otherwise) the asker's device runs the same work again, and draws that only once the claim is final. A different result is disputed in the log, and the checkers get the key. Two votes settle it, and whoever claimed it is distrusted. An output that can't be had or opened is asked for once more, and disputed if nothing better comes. The command then ends with an error, and never gives this device's own result in its place.

**Checking others.** A member whom the log names as builder, auditor or verifier votes in disputes while `chronolog serve` runs. To be shown a sealed run they need a key in the log, which `serve --executor` publishes; `serve --checker` alone votes only on public ones. Both also check some (`--part`) of the public runs of others.

**What is kept.** The asker keeps the key of each open request in `.chronolog/runs`, without its input, and erases it once the output is delivered. `serve` keeps its keys and what it said in `.chronolog/serve.sqlite`. `--new-key` offers another one; the old one stays until the last deadline of what was sealed to it has passed. Both are readable to their owner alone, and belong in no repository. Only one `serve` can use a store.

**What it doesn't do.** An executor can read what it runs; [runs on hidden data](PRIVATE_RUNS.md) among three members are the way around that, for small programs on numbers. Programs that need the OS image, a drive or the network can't be sent, only one WebAssembly module with arguments and input.
