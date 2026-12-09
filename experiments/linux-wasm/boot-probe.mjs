#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Run in a child process: the upstream host owns native workers and live clocks.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const directory = resolve(process.argv[2])
const profile = process.argv[3] ?? 'raw'
assert.ok(['raw', 'musl'].includes(profile), 'Unknown probe profile')
const { bootMachine, bootConsole, consoleDevice } = await import(
  pathToFileURL(join(directory, 'runtime/kernel/dist/index.js')).href
)
let output = ''
const sink = () => new WritableStream({
  write(bytes) {
    const text = new TextDecoder().decode(bytes)
    output += text
    process.stdout.write(text)
  },
})
const machine = await bootMachine({
  cpus: 1,
  args: ['rdinit=/init', 'panic=-1'],
  initcpio: await readFile(join(directory, profile === 'raw' ? 'initramfs.cpio' : 'musl-initramfs.cpio')),
  plugins: [bootConsole(sink()), consoleDevice(null, sink())],
})
const timeout = setTimeout(() => {
  machine.close()
  process.stderr.write('Native Linux/Wasm probe timed out\n')
  process.exitCode = 1
}, 20_000)
try {
  await machine.closed
  const prefix = profile === 'raw' ? 'CHRONOLOG_LINUX_WASM_' : 'CHRONOLOG_MUSL_'
  const markers = profile === 'raw' ? ['VFS', 'CHILD', 'PRIVATE_MEMORY', 'PASS'] : ['STARTUP', 'STDIO', 'POSIX_SPAWN', 'FILTER', 'PASS']
  for (const suffix of markers)
    assert.ok(output.includes(`${prefix}${suffix}`), `Missing ${suffix} marker`)
  assert.ok(!output.includes(`${prefix}FAIL`), 'Guest reported a failed assertion')
  console.log('CHRONOLOG_SPIKE_RESULT ' + JSON.stringify({
    boot: true,
    ...(profile === 'raw' ? {
      directLinuxSyscalls: true,
      fileRoundTrip: true,
      explicitCallbackClone: true,
      waitAndExitStatus: true,
      isolatedProcessMemory: true,
    } : {
      muslStartup: true,
      stdioAndAllocation: true,
      posixSpawnAndWaitpid: true,
      unchangedFilterSource: true,
      linuxFileRedirection: true,
    }),
    cleanPoweroff: true,
    portableContinuation: false,
    deterministicExecution: false,
  }))
} finally {
  clearTimeout(timeout)
  machine.close()
}
