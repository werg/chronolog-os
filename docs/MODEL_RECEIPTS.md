# Model calls and other requests of standing tasks

A [standing task](STANDING_TASKS.md) can ask the network, such as a model or a price service, while its owner's device is off. Each request leaves a receipt, which comes back sealed with the output.

```
chronolog every 1d chronolog-tools --ask 'model=POST https://api.example.org/v1/messages' --with-key model --in prompt.json \
  --on bob --session host.mjs -- curl -s https://api.example.org/v1/messages -H 'content-type: application/json' --data-binary @-
```

`curl` of `chronolog-tools` is enough for a call that stays the same. A program of one's own opens `/dev/http` (Chronolog's `docs/PROC_HTTP.md`).

## Two people name each request

**The task's owner** names addresses: `--ask '<name>=<METHOD> <address>'`, up to 16. An address that ends with `*` stands for all that begin like it. `--asks 3` lets a run ask each of them three times and not once. The list is sealed with the program. The log shows the names alone.

**Whoever runs the task** names sites in their session, for whom, and how often:

```ts
return { app, tasks: { outside: { sites: {
  'https://api.example.org': { for: ['alice'], perDay: 200, key: { header: 'authorization', value: `Bearer ${process.env.API_KEY}` } },
  'http://127.0.0.1:11434': { for: ['alice'], perDay: 1000 },
} } }, close: () => app.close() }
```

`for` has accounts or key ids, and `perDay` counts for all of them together (UTC).

- If a site isn't there, isn't for this owner, or has no key where the task wants one, the task isn't run there. `serve` says why. **The owner isn't told**, and sees only that nothing comes. Who stands by can step in.
- An address that the task doesn't name, and a request above either limit, is not sent. The program reads `denied`.
- Where a site sends on to another address, the program gets that answer, and it is not followed.
- Only `https://` goes out. `http://` is for the device itself, such as a model that runs there.

## Who sees what

| Who | Sees |
|---|---|
| Whoever runs the task, and each standby | everything: program, input, each request and each answer |
| The site, such as a model's provider | what the program sends it, which can be all that it was given; the account of the key; the network address of whoever runs the task, and not the owner's |
| Every reader of the log | the names of the requests |

**So a model call is never private from the provider, nor from whoever runs it.** It is for somebody whom the owner trusts. With a model on that person's own device nobody else sees the prompt. There is no mode that hides it from both: `--private` is refused for tasks, and nothing is sent in its place.

**Keys** stay in the session of whoever runs the task. One is put into a request as it leaves, and replaced by `[key]` where an answer repeats it as it is. An answer that spells it otherwise, such as in base64, isn't recognised. Of an answer's headers only `content-type`, `location` and `retry-after` are passed on. Don't put a key into the input or the address of a task: whoever runs it could read it, and the address stands in the receipt.

## What it can cost

A request is counted and marked on disk before it goes out. After a crash one that may have been sent is not sent again, unless it is a `GET`: the program reads `uncertain`. An answer that has come is kept, so a run that is made again after a failure uses it. **Each seat asks for itself:** if the first one asked and then couldn't say so, whoever steps in asks again. A run asks at most as often as the task says, in each seat.

Who pays is whoever the key belongs to. The ledger's contract `tasks` pays for runs, and doesn't know of a model's price: agree on a price for each run that covers it.

## A receipt

```text
chronolog-outside-receipt/v1
{ format, name, method, url, request, atMs, response }
request  = the digest of the whole request as the program made it, without the key
response = { status, headers, bytes, body: ref or null }  or  { error, detail }
```

Refused and failed requests have one too. `chronolog every fetch <task id>` lists them, with the model and the tokens where an answer in JSON names them.

The receipts are part of the slot's record, and its leaf in the beat is made of them. So whoever ran it can't show other ones later, and the run can be made again with the same answers (`slotWork`). **Nothing shows that the site gave them.** It is the word of whoever ran the task, also for the model that is named there. Classical signatures of TLS prove nothing under this project's rules, and no such service signs with a hash-based or lattice key.

A run is ended at each request and made again with the answer, so a program with many requests takes its fuel once for each. The answers to one run have 4 MiB together at most, and one is waited for up to 10 minutes.

## What isn't built

- **Receipts that can be checked, for open weights** (`chronolog-model-receipt/v1` with TOPLOC's fingerprints). They need a model server that gives its activations, and measured rates of false alarms on two kinds of GPU and two quantisations. Without those numbers a verdict would be a guess.
- Checking a closed model by asking again and comparing.
- Answers that a service signs.
