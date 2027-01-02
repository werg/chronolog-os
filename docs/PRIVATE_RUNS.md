# Runs on hidden data

Three named members of a log can run a program on input that none of them can read. Each gets a share of it, they compute on the shares together, and whoever asked puts the output together. The protocol and the log's side are Chronolog's (its `docs/PRIVATE_COMPUTE_PHASE2-4.md` §5 and §6.6, and `docs/SECRET_PROGRAMS.md` for the programs).

```
chronolog serve --split --session host.mjs                                  # bob, carol and dave: each takes a seat
chronolog run ./auction.wasm second_price --private --with bob,carol,dave \
  --secret 'u64*8' --output u32,u64 --in bids.bin --session host.mjs        # has those three run it, and nobody else
chronolog run fetch <request id> --private --session host.mjs               # its output, after this command was stopped
chronolog serve --split --leave --session host.mjs                          # this device isn't asked any more
```

`--with` takes key ids or account ids, never display names. `serve --split --executor` does both kinds of work in one process.

## Who can read it

The command shows this with their names before it deals anything, with `--yes` too:

| Who | Sees |
|---|---|
| One of the three | nothing of input and output |
| **Any two of the three together** | **the input and the output.** You would not notice, and no key prevents it. So choose three who have no reason to work together, on machines that no single person runs |
| Every reader of the log | the program, its public input, how many hidden numbers go in and come out, who asked whom and when |
| Whoever runs the log's service | that, and the network addresses, unless a session goes through a relay. Seats talk through it where there is no link between them, in sealed messages |

`--provider` of `serve` names whose machine it is. The command says so when two seats name the same one. Nobody checks the name. Two seats of one account are refused.

The protocol is new, and nobody outside the project has reviewed it. The command says that too.

## The program

It is a WebAssembly module that computes on hidden numbers without branching on them (Chronolog's crate `chronolog-secret` makes that hard to get wrong). `second_price` above is the function to call.

- `--secret` says which numbers lie in the input and `--output` which come out: `u8`, `u16`, `u32`, `u64`, `*n` for several, with commas between them. They lie without gaps, each with its lowest byte first. At most 16 come out.
- `--public-in` is an input that everybody may read.
- The answer has the numbers as text, and `--out` writes them as bytes.

**Compiling is a run like any other.** The program is made into a circuit by Chronolog's `secret-compiler`, itself a WebAssembly program, in the same sandbox as every other run. Its work is the public part of the request. Each seat runs it again and refuses a circuit that came out otherwise, so what is computed is the program that the log shows. A program that isn't fit for hidden data is refused here, before anybody is asked, with the compiler's own words.

## What happens when something goes wrong

- **One liar can stop a run, and can't make a wrong output pass.** The seats check each other before anything is given out, the outputs leave only once two seats said the same and that is final, and the asker takes an output only if two of the three parts fit together. Two that fit are right as long as only one of the three lies.
- **Once two agreed, the third can't keep the output back.** Any two parts are enough, and the command doesn't wait for the last one. Only if the first two don't fit does it wait for the third, which shows which was wrong.
- After a failed attempt **the same three** try again, `--redos` times (2 unless said otherwise). The input is dealt for all attempts at once, each with keys of its own, so the asker's device may be off after the command said `asked:`. A seat asks for the next attempt if the asker doesn't.
- A seat that is silent for a quarter of `runMs` (two minutes at least) is missed, and that ends the attempt.
- What a seat refuses for good (the fuel, the traffic, another compiler) isn't tried again.
- If nothing comes of it, the command ends with an error that says who said what. It never asks others, makes do with two, or runs the program here.

## What is kept on disk

| Where | What |
|---|---|
| Asker, `.chronolog/runs` | the key that opens the output, and until the log has them the sealed dealings. Not the input. Erased once the output is delivered, and the request leaves the log with it |
| Seat, `.chronolog/serve.sqlite` | the seat's keys, and for each run what it needs to go on after a restart, sealed under the key that it was asked with. Deleted once all three gave their part, or nothing can come of the run |

Both are readable to their owner alone. Only one `serve` can use a store. **A seat that lost its store** has another key, and refuses what was dealt to the old one.

A run goes by the keys that its seats had when it was asked. So a seat that leaves, or takes another key with `serve --split --new-key`, still does what was asked of it before, as long as it serves. The old key stays in its store until no run needs it.

## The session

`openSession` returns what such runs need beside the session:

```ts
return {
  app, close: () => app.close(),
  split: {},        // or { topic } if it isn't called `groups`
}
```

- The topic runs Chronolog's program `groups` (`@chronolog/derivations/groups.wasm`) as a batch program. How long owners have to deal and seats to compute, `dealMs` and `runMs`, are the first two numbers of its config, and everybody reads them there. Its entries need more fuel than a log gives by default: `settings: { '/': { limits: { fuel: 10_000_000 } } }`. `tests/split-seat.test.ts` has all of it.
- The compiler is `@chronolog/derivations/secret-compiler.wasm`. Asker and seats need the very same module, so a seat with another version of that package can refuse (`other_circuit`). Example programs, `second_price` among them, are in `@chronolog/derivations/secret-programs.wasm`.
- Whoever takes a seat has to be allowed to send live signals in the log.

## What it doesn't do yet

- Standing tasks: `every --private` is refused, since each run needs its input dealt anew while its owner is away.
- Inputs of several people in one run. Chronolog's program allows it, and there is no command for it.
- Outputs for the log or for somebody else than the asker, which the program `groups` refuses, groups that are drawn rather than named, and paying.
