//! One machine command, run to its end inside a single invocation: the pump that steps the pinned
//! machine, serves its 9P requests from the drive, and holds the `chronolog-execd` conversation.
//!
//! Everything the run depends on is an argument: the machine (opened from its checkpoint), the
//! drive as the command found it, the device state the last command left, the command and its time.
//! No clock: guest time advances only by the guest's own cycles and, when it idles, straight to its
//! next timer. The run ends at the first idle moment after the answer with nothing in flight, so the
//! checkpoint it leaves is quiet; or, past the command's cycle budget, it is rejected.

import { base64Decode, utf8Decode } from './bytes.mjs'
import { decodeVsock, ExecCall, refuse } from './exec.mjs'
import { NinePServer } from './server.mjs'

/**
 * Run as root before a command (`/bin/sh -c USERS_SCRIPT users <user:uid:principal>...`): the users
 * listed, the first being the one the command runs as, are exactly the Chronolog-keyed accounts
 * (GECOS `chronolog=`) in `/etc/passwd` (in the shared group, home `/home/<user>`), and nobody else
 * holds their names or uids. A folded run lists only its own user: the machine's other users are
 * looked up through `chronolog nscd`, one at a time, so a command depends only on those it looks
 * up. A live machine may list them all. With the drive mounted at /mnt, `/home` is the drive's (a bind mount), so homes outlive
 * the run; the user's own home is made when it has none.
 */
export const USERS_SCRIPT = `set -e
me="\${1%%:*}"
list=/run/chronolog-users
: > "$list"
for u in "$@"; do echo "$u" >> "$list"; done
grep -q '^chronolog:' /etc/group || echo 'chronolog:x:1000:' >> /etc/group
awk -F: -v L="$list" 'BEGIN { while ((getline l < L) > 0) { split(l, f, ":"); n[f[1]] = 1; u[f[2]] = 1 } }
  !($5 ~ /chronolog=/ || ($1 in n) || ($3 in u))' /etc/passwd > /etc/passwd.new
while IFS=: read -r name uid principal; do
  echo "$name:x:$uid:1000:,chronolog=$principal:/home/$name:/bin/bash" >> /etc/passwd.new
done < "$list"
mv /etc/passwd.new /etc/passwd
if [ -f /etc/shadow ]; then
  awk -F: 'NR == FNR { p[$1] = 1; next } ($1 in p)' /etc/passwd /etc/shadow > /etc/shadow.new
  while IFS=: read -r name uid principal; do
    grep -q "^$name:" /etc/shadow.new || echo "$name:!:0:0:99999:7:::" >> /etc/shadow.new
  done < "$list"
  mv /etc/shadow.new /etc/shadow
fi
if grep -q ' /mnt 9p ' /proc/mounts; then
  [ -d "/mnt/home/$me" ] || mkdir -p "/mnt/home/$me"
  grep -q ' /home ' /proc/mounts || { mkdir -p /home; mount --bind /mnt/home /home; }
  if command -v chronolog >/dev/null; then chronolog nscd || true; fi
elif [ ! -d "/home/$me" ]; then
  mkdir -p "/home/$me"; chown "$me:chronolog" "/home/$me"
fi
`

/**
 * Where a command's caches go unless it says otherwise: the run's own memory (`/tmp`), never the
 * drive. A home is on the drive, so a cache under `~` would land in the log, cost every replica its
 * bytes, and make a command depend on another's cache writes. A session keeps its /tmp, so its
 * caches stay warm from one command to the next.
 */
export function cacheEnv(user) {
  const dir = `/tmp/.cache-${user ?? 'root'}`
  return {
    XDG_CACHE_HOME: dir,
    PIP_CACHE_DIR: `${dir}/pip`,
    PYTHONPYCACHEPREFIX: `${dir}/pycache`,
    npm_config_cache: `${dir}/npm`,
    YARN_CACHE_FOLDER: `${dir}/yarn`,
    GOCACHE: `${dir}/go-build`,
  }
}

const STEP_CYCLES = 10_000_000
const IDLE_TICK = 50_000
const FIRST_PORT = 40_000

/**
 * `machine`: an open `chronolog:machine` (step, read9p, complete9p, vsockPush, vsockDrain).
 * `device`: what the last command left (`{ ninep, nextPort }`) or null.
 * `users`: the machine's users (`[{ principal, user, uid }]`), which it looks up through the share.
 * `log`: the command's way to the log (a `LogPort`), or null for none.
 * `command`: `{ argv | cmd, stdin?, cwd?, env?, timeoutMs?, account?: { principal, user, uid } }`:
 * with `account`, the command runs as `account.user` (`USERS_SCRIPT` first makes it the machine's).
 * Returns `{ result, device, cycles, users }` or `{ rejected, cycles, users }` (`users`: the lookups
 * it made, `UserTable.reads`).
 */
export function runCommand({ machine, drive, users = [], log = null, device = null, command, timeMs, maxCycles }) {
  const server = new NinePServer({ drive, timeMs, state: device?.ninep ?? null, users, log })
  let nextPort = device?.nextPort ?? FIRST_PORT
  const rx = []
  const send = pkt => { rx.push(pkt) }
  const calls = []
  const user = command.account?.user ?? null
  const begin = request => {
    const call = new ExecCall({ localPort: nextPort, request, send })
    nextPort = nextPort >= 60_000 ? FIRST_PORT : nextPort + 1
    calls.push(call)
  }
  const execRequest = () => ({
    op: 'exec',
    ...(command.argv ? { argv: command.argv } : { cmd: command.cmd ?? '' }),
    env: { ...cacheEnv(user), ...command.env },
    ...(command.cwd ? { cwd: command.cwd } : {}),
    ...(user ? { user } : {}),
    ...(command.stdin ? { stdinB64: command.stdin } : {}),
    timeoutMs: command.timeoutMs ?? 600_000,
  })
  if (user !== null) {
    const a = command.account
    begin({ op: 'exec', argv: ['/bin/sh', '-c', USERS_SCRIPT, 'users', `${a.user}:${a.uid}:${a.principal}`], env: {}, timeoutMs: 60_000 })
  } else {
    begin(execRequest())
  }

  const start = machine.step(0, 0).cycles
  let last = null
  for (;;) {
    while (rx.length > 0) machine.vsockPush(rx.shift())
    const current = calls[calls.length - 1]
    if (current.done) {
      if (user !== null && calls.length === 1 && !current.error && current.answer?.ok && current.answer.exitCode === 0) {
        begin(execRequest())
        continue
      }
      if (last !== null && last.kind === 'wfi' && rx.length === 0) break
    }
    const used = (last?.cycles ?? start) - start
    if (used >= maxCycles) return { rejected: 'out_of_fuel', cycles: used, users: server.users.reads }
    let advance = 0
    if (last !== null && last.kind === 'wfi') {
      const wake = last.wakeAtMtime
      advance = wake !== null && wake !== undefined && wake > last.mtime ? wake : last.mtime + IDLE_TICK
    }
    const res = machine.step(Math.min(STEP_CYCLES, maxCycles - used), advance)
    last = res
    if (res.kind === 'virtioMmio9p') {
      machine.complete9p(server.handleFrame(machine.read9p()))
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'virtioMmioVsock') {
      for (const raw of machine.vsockDrain()) {
        const p = decodeVsock(raw)
        if (p === null || p.type !== 1) continue
        const call = calls.find(c => c.localPort === p.dstPort && !c.done)
        if (call !== undefined && p.srcPort === 2000) call.onPacket(p)
        else if (!(call === undefined && calls.some(c => c.localPort === p.dstPort))) refuse(p, send)
      }
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'halted' || res.kind === 'fatal') {
      throw new Error(`MACHINE_STOPPED:${res.kind}`)
    }
  }

  const code = server.flush()
  if (code !== null) return { rejected: `drive:${code}`, cycles: (last?.cycles ?? start) - start, users: server.users.reads }
  const final = calls[calls.length - 1]
  let result
  if (final.error) result = { exitCode: 125, stdout: '', stderr: `chronolog: ${final.error.message}\n` }
  else if (user !== null && calls.length === 1 && final.answer?.ok) {
    // The users could not be set up: the command never ran
    result = { exitCode: 125, stdout: '', stderr: `chronolog: users: ${utf8Decode(base64Decode(final.answer.stderrB64 ?? ''))}` }
  }
  else if (!final.answer?.ok) result = { exitCode: 125, stdout: '', stderr: `chronolog: ${final.answer?.error ?? 'failed'}\n` }
  else {
    result = {
      exitCode: final.answer.exitCode,
      stdout: utf8Decode(base64Decode(final.answer.stdoutB64 ?? '')),
      stderr: utf8Decode(base64Decode(final.answer.stderrB64 ?? '')),
    }
  }
  if (user) result.user = user
  return { result, device: { ninep: server.exportState(), nextPort }, cycles: (last?.cycles ?? start) - start, users: server.users.reads }
}

/** What the image's init prints on the console once Alpine is up and `chronolog-execd` is starting. */
export const READY_MARKER = 'CHRONOLOG_ALPINE_READY'
/** Guest cycles between attempts to reach `chronolog-execd` while it is still binding its port. */
const EXECD_RETRY_CYCLES = 20_000_000
const CONSOLE_KEPT = 8192

/**
 * Boot a fresh machine (opened with `open({ boot })`) to the point every command starts from: Linux
 * up, the drive mounted, `chronolog-execd` answering. Steps it, serving 9P from the drive and
 * refusing vsock connections, until the console says `READY_MARKER`; then asks execd for a ping,
 * again every `EXECD_RETRY_CYCLES` until it answers; then runs on to the first quiet moment, so
 * the checkpoint is idle. Deterministic like a command: guest time moves only by its own cycles.
 * Returns `{ result, device, cycles, users }` (`result.stdout`: the console's last bytes) or
 * `{ rejected, cycles, console }`.
 */
export function bootMachine({ machine, drive, users = [], log = null, timeMs, maxCycles }) {
  const server = new NinePServer({ drive, timeMs, state: null, users, log })
  let nextPort = FIRST_PORT
  const rx = []
  const send = pkt => { rx.push(pkt) }
  let call = null
  let callAt = 0
  let console = ''
  let ready = false
  const start = machine.step(0, 0).cycles
  let last = null
  const used = () => (last?.cycles ?? start) - start
  for (;;) {
    while (rx.length > 0) machine.vsockPush(rx.shift())
    const out = machine.uart()
    if (out.byteLength > 0) {
      console = (console + utf8Decode(out)).slice(-CONSOLE_KEPT)
      if (!ready && console.includes(READY_MARKER)) ready = true
    }
    if (ready) {
      const now = last?.cycles ?? start
      if (call !== null && call.done && !call.error && call.answer?.ok) {
        if (last !== null && last.kind === 'wfi' && rx.length === 0) break
      } else if (call === null || (call.done && now - callAt >= EXECD_RETRY_CYCLES) || (!call.done && now - callAt >= 4 * EXECD_RETRY_CYCLES)) {
        call = new ExecCall({ localPort: nextPort, request: { op: 'ping' }, send })
        callAt = now
        nextPort += 1
      }
    }
    if (used() >= maxCycles) return { rejected: ready ? 'execd_unreachable' : 'boot_out_of_fuel', cycles: used(), console }
    let advance = 0
    if (last !== null && last.kind === 'wfi') {
      const wake = last.wakeAtMtime
      advance = wake !== null && wake !== undefined && wake > last.mtime ? wake : last.mtime + IDLE_TICK
    }
    const res = machine.step(Math.min(STEP_CYCLES, maxCycles - used()), advance)
    last = res
    if (res.kind === 'virtioMmio9p') {
      machine.complete9p(server.handleFrame(machine.read9p()))
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'virtioMmioVsock') {
      for (const raw of machine.vsockDrain()) {
        const p = decodeVsock(raw)
        if (p === null || p.type !== 1) continue
        if (call !== null && p.dstPort === call.localPort && p.srcPort === 2000 && !call.done) call.onPacket(p)
        else if (call === null || p.dstPort !== call.localPort) refuse(p, send)
      }
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'halted' || res.kind === 'fatal') {
      return { rejected: `boot_${res.kind}`, cycles: used(), console }
    }
  }
  const code = server.flush()
  if (code !== null) return { rejected: `drive:${code}`, cycles: used(), console }
  return {
    result: { exitCode: 0, stdout: console, stderr: '' },
    device: { ninep: server.exportState(), nextPort },
    cycles: used(),
    users: server.users.reads,
  }
}
