// SPDX-License-Identifier: MIT
// A program at its terminal, and keys as they are pressed: os.mts … -u ready -i xq -- /pkg/test/lib/terminal.ts
import { isatty } from 'node:tty'

const wrong: string[] = []
function check(what: string, got: unknown, expected: unknown): void { if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(`${what}: ${JSON.stringify(got)}`) }

const { stdin, stdout, stderr } = process
check('what is a terminal', [stdin.isTTY, stdout.isTTY, stderr.isTTY, ...[0, 1, 2].map(isatty)], Array.from({ length: 6 }, () => true))
check('it has a size', stdout.columns > 0 && stdout.rows > 0, true)

let keys = '', ticks = 0
const timer = setInterval(() => { ticks++ }, 100), late = setTimeout(() => { end() }, 20_000)
stdin.setRawMode(true)
stdin.setEncoding('utf8')
stdin.on('data', (text: string) => { keys += text; if (keys.endsWith('q')) end() })
check('raw', stdin.isRaw, true)
// Without an Enter: only a raw terminal gives them
stdout.write('ready')

function end(): void {
  clearInterval(timer)
  clearTimeout(late)
  stdin.setRawMode(false)
  stdin.pause()
  check('the keys', keys, 'xq')
  check('timers go on while it waits', ticks > 0, true)
  check('raw at the end', stdin.isRaw, false)
  console.log(wrong.length === 0 ? '\nterminal ok' : `\n${wrong.join('\n')}`)
  process.exitCode = wrong.length === 0 ? 0 : 1
}
