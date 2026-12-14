# Moderation audit: who can do what on the public Desktop demo

Track UX7, 2026-12-14. Code read: Chronolog `demo-flagship` worktree (1151cb76), Tendriller `demo-flagship`
(ef0858b8), Chronolog OS `demo-flagship` (f224879). Paths are relative to each repository.

The demo preset opens the page as `write-anonymous` (Tendriller
`docs/tutorial/templates/desktop/template.json:31`): anyone reads, and anyone writes as a guest
without signing in. This note lists what that grants, what owners and administrators can already
do about it, and what is missing.

## 1. How authority works today

### Chronolog page log (upstream)

| Concept | Where | What it does |
| --- | --- | --- |
| Roles | `packages/peer-session/src/datalog-authority.ts:22` | `owner`, `admin`, `key-courier`, `writer`, `reader`. Members join with a device record. |
| Guest writes | `datalog-authority.ts:145-152`, fold rule `:3406-3410` | `guest_writes` register: `who` (`signed-in` or `anyone`), `topics` (null: all), `limits`. Only `admin` sets it. Guests write commands only; they never bind, upgrade or assert authority. Reducers see `tx.guest`. |
| Guest standing | `datalog-authority.ts:333-353` | A guest fact counts only if guest writes are open for its topic and neither its key nor its sign-in account is banned. |
| Guest limits | `datalog-authority.ts:161-179`, `log-guest-quota.ts:58-73` | Per window of author time (default 60 s): 30 facts per key, 60 per account, 600 for all guests, 64 KiB per fact. Decided in the fold from the facts themselves, so every replica agrees; refused as `quota`. The host also meters uploads (Tendriller `server/src/notary-log.ts:86-115`). Modeled in `specs/tla/GuestQuota.tla`. |
| Ban | `datalog-authority.ts:515-518`, fold rule `:3421-3431`; API `log-application.ts:2083-2091` | An authority fact. Subject is a device key or `account:<id>`. Needs `admin`. The log's creator is never banned. Stops guest writes, joining, guest uploads and signed-in-guest signals. |
| Withdraw | `datalog-authority.ts:519-524`, fold rule `:3432-3435`; API `log-application.ts:2097-2125` | An authority fact listing fact ids (needs `admin`). Every replica folds again as if those facts were never sent; the service drops their bodies. `withdrawBy(subject)` withdraws every **final** fact this device holds by a key or account. |
| Command listings | `log-session.ts:752` (`finalCommands`), `:856` (`provisionalCommands`) | Who wrote each command, when, and with which sign-in account. Enough to pick a guest's facts since a time. |
| Signals | `log-application.ts:3393-3400`, relay `log-service-runtime.ts:2832-2839`; model `specs/tla/GuestSignals.tla` | Readers use signals. On a public log, signed-in guests may send while their sign-in holds and they are not banned. Where `who` is `anyone`, **anyone** may send. |
| Fold time | `log-session.ts:2157-2161` | Guest standing is judged with the authority at the fact's authored position. |

### Tendriller host and Desktop page

| Concept | Where | What it does |
| --- | --- | --- |
| Access levels | `session/log-admission.mjs:38-43`, `setAccess` `:50-62` | `private`, `read`, `write` (signed-in guests), `write-anonymous` (anyone). |
| Owner extensions | `session/log-admission.mjs:402-462`, gated to write `:538`, quorum-governed `:528-534` | `admission.access`, `admission.guests` (topics and limits), `admission.ban`, `admission.withdraw` (by ids or `{ by }`). All are real authority facts. |
| Desktop rights in the UI | `docs/tutorial/templates/desktop/page.mjs:144-158`, `:2097-2111` | `canWrite()` follows `admission.state` and `name.state`. `administrator` comes from `admission.state.administrator`. |
| Window manager reducer | `docs/tutorial/templates/desktop/domain.mjs` | `isAdmin` `:33` is `ctx.can('administrator')`. A window belongs to its opener's principal (account, else key) `:35-39`. Only `registerApp` needs admin `:167-174`. Close: owner or admin, pinned needs admin `:304-311`. Seats: the holder leaves; the window owner or an admin frees any seat `:176-183`. 10 windows per user, 16 per room `:28-29`. |
| Window eviction | `domain.mjs:280-286` | At 16 windows, **anyone's** open evicts the oldest unpinned window, whoever owns it. |
| Process permissions | Chronolog `packages/materializer/src/std/programs/proc-tree.mjs:84-112`; Tendriller `docs/tutorial/shared/helpers/proc-operation.mjs:259-270` | Rules are `owner`, `writers`, `admins`, `anyone` or a principal list, fixed at spawn. `writers` includes every guest (`tx.guest !== undefined`). Admins pass every rule. A fork copies its parent's permissions (`proc-tree.mjs:769-770`). No command changes a live process's permissions. |
| Presence | `docs/tutorial/shared/helpers/presence.mjs:15-28` | Online devices, keyed by device key. Labels are self-declared and untrusted. |
| Window groups | `docs/tutorial/shared/helpers/window-group.mjs` | Live drafts and cursors over signals. Each frame carries the sender's key (`authorId`). |
| Guest names | `docs/tutorial/templates/desktop/guest-name.mjs` | "Calm Otter 3f" from the first 4 hex digits of the device key. It is the same on every visit from one device. |

### Chronolog OS

| Concept | Where | What it does |
| --- | --- | --- |
| Admin | `packages/wasm-os/src/accounts.mjs:53-55` | `ctx.can('administrator')`. Gates OS policy and package changes (`os-topic.mjs`, `os:admin_only`). |
| Identity kind | `accounts.mjs:43-51` | `anonymous`, `signed-in` or `member`, from `tx.guest`. Exported to commands as `CHRONOLOG_IDENTITY`. |
| Unix accounts | `accounts.mjs:121-160` | An anonymous guest gets a generated `anon-<adj>-<noun>` account on its first run. One account per principal, which is the key for an anonymous guest. |
| Drive policy | Tendriller `domain.mjs:417-422` | `/system` is admin-only, `/home/<user>` belongs to its user, `/shared` is open to every writer including guests, 256 KiB per file. |
| Root by consensus | `os-services-topic.mjs:44-57`, `:62-71`; `accounts.mjs:199-207`; model `verification/tla/SignedOsServices.tla` | `sudo request {argv, cwd, quorum}`. The requester's own ballot counts as yes. One ballot per account. Quorum is `max(1, minQuorum, requested)`. |
| Sudo quorum floor | `os-browser.mjs:255-276`; Tendriller `docs/tutorial/templates/desktop/setup.mjs:106-107` | `minQuorum` defaults to 1, and the Desktop does not set it. |

## 2. What owners and administrators can already do

All of these are signed authority facts, so every replica agrees. None of them has a Desktop UI.

1. Change who may write: `admission.access` to `read` (guests stop writing) or `write` (sign-in required).
2. Restrict guest topics or tighten guest limits with `admission.guests { topics, limits }`.
3. Ban a key or an account with `admission.ban`.
4. Undo everything an author wrote with `admission.withdraw { by }`, but only facts that are already final.
5. Close any window, including pinned ones, and free any seat (wm reducer admin bypass).
6. Signal or kill any process: proc-tree admins pass every permission rule.
7. Pin windows so that guests cannot close them and they are never evicted.

## 3. Gaps, by severity

### Critical

- **G1. An anonymous visitor can become root on their own.** The Desktop binds sudo with `minQuorum` 1
  (`setup.mjs:107`, default `os-browser.mjs:260`). Any account holder, including the `anon-*` account a
  guest gets on its first run, can request quorum 1. Its own yes approves the request at once, and
  its next run executes as root. That run can change the OS package map that every member uses. A
  quorum floor alone would not fix it: anonymous accounts are free, so one person can cast many
  ballots.
  **Fix (OS, this track):** anonymous guests may neither request nor vote unless the binding opts in.
  The Desktop also sets a floor of 2.
- **G2. A banned anonymous key can still send signals on a `write-anonymous` page.** Both the
  device (`log-application.ts:3398`) and the relay (`log-service-runtime.ts:2836`) return true for
  `who === 'anyone'` before they check the ban list. A banned vandal can keep sending presence,
  window-group drafts, cursors and live simulation inputs. **Upstream need U-M1.**

### High

- **G3. Any guest can evict everyone's windows.** At 16 windows, an open evicts the oldest unpinned
  window of any owner (`domain.mjs:280-286`). Two guests with 10 windows each can churn the whole
  room. **Fix (Tendriller wm, this track).**
- **G4. No per-window read-only mode.** Nothing stops a guest from using a given window while other
  people's windows stay open to guests. For wm-backed windows (GUI apps, simulations, saved
  points), a wm guard can enforce it. For terminal and process windows it cannot: process rules
  are fixed at spawn, `writers` includes guests, and no command changes them. **Upstream need
  U-M2.** A page-wide restriction already works: drop `procs` from guest topics.
- **G5. No kick.** In a peer-to-peer page there is no session to end. What a guest holds is its
  windows, its seats and its processes. An admin can remove them one by one today, but nothing
  does it as one step. **Fix (Tendriller wm, this track).**
- **G6. "Undo a vandal" waits for finality and has no "since".** `withdrawBy` scans final facts only
  (`log-application.ts:2112-2123`; also noted in Chronolog `docs/PERFORMANCE.md` item 7), and it
  withdraws everything the author ever wrote. `finalCommands` and `provisionalCommands` are public,
  so Tendriller can withdraw "by this author since T", provisional facts included. **Fix
  (Tendriller `admission.withdraw`, this track).**

### Medium

- **G7. A banned guest can come back as new.** An anonymous identity is a device key. Clearing site
  data mints a new one, so a key ban stops one device profile, not one person. Options that exist
  today: require sign-in to write (`write`; bans then name `account:<id>`) and tighten `perLog`
  (which caps all anonymous guests together). Missing: a lower rate for keys first seen recently.
  **Upstream need U-M3.**
- **G8. A ban takes effect at its own authored time.** The fold judges a guest fact with the
  authority at the fact's authored position (`log-session.ts:2157`). The service checks bans at
  receipt (`log-service-runtime.ts:1366`), but a banned key can sign facts dated just before its ban.
  Peer links then deliver those facts, within the slack that history stays open. Withdrawing them
  repairs it. **Upstream question U-M4**: judge guest facts against bans at
  max(authored time, the anchor they cite).
- **G9. Guests can fill shared registries.** The 32 community package slots (`domain.mjs`,
  `installPackage`) are one example, and SQL tables in `db` have no row-level guard. These are
  bounded by guest limits and undone by withdrawing. No change this round; recorded for later.
- **G10. Self-declared names.** Presence labels are untrusted. An administrator's list must name a
  guest by its key (the guest name and a fingerprint), never by its label.

### Missing UI

There is no Desktop panel that tells a visitor what they may do and why, and no admin list of
present guests with actions. The page's only rights signals are `canWrite()` and `administrator`.

## 4. Upstream needs (sent to the coordinator)

Status at the end of UX7: G1 is fixed in this repository (members-only sudo voters, a floor of 2,
`upgradeOsServices` for pages bound before). U-M1 lands with Chronolog main (DX14). U-M2 is on
Chronolog `integration` (5a1b53a9, `member-permissions` 50ee9c3b); the Desktop's Who can do what
panel uses it to make a program window watch-only for guests. The Shared Terminal's command line
runs through `os/desktop`, not the process tree, so it stays page-wide (guest topics without
`os/desktop`, `os/journals` and `procs`). U-M3 and U-M4 are open. Undo since a time (G6) is
Tendriller's `withdrawSince`.

- **U-M1 (signals and bans).** In `LogApplicationSession#mayUseSignals` (`log-application.ts:3393`) and
  `LogServiceRuntime#canUseSignals` (`log-service-runtime.ts:2832`), check
  `regs.banned.has(signerHex)` before the `who === 'anyone'` shortcut. Devices should also drop
  received signal frames and presence from a banned signer, judged by the latest authority. Extend
  `specs/tla/GuestSignals.tla` with an `anyone` mode and a banned anonymous signer.
- **U-M2 (process permissions after spawn).** Add a proc-tree command such as
  `setPermissions { pid, permissions }`, allowed for admins and the process owner. Add a rule that
  admits members but not guests (for example `members`: `ctx.can('writer')` without the
  `tx.guest` shortcut). With both, a Desktop window can switch a shared terminal to read-only for
  guests at the authority layer.
- **U-M3 (newcomer limits).** Add optional `perNewKey` and `newKeyMs` fields to `GuestLimits`: a lower
  per-window count for guest keys whose first accepted fact is younger than `newKeyMs`. Like the
  other limits, it would be decided from the facts in the fold.
- **U-M4 (ban timing).** See G8.
- Nice to have: `withdrawBy(subject, { sinceMs, provisional: true })` upstream, so that
  Tendriller's version (G6) becomes a thin call.
