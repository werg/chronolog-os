// SPDX-License-Identifier: MIT
// Conversion-time commutation profiles. A profile records which pairs of input
// classes gave the same complete result in both orders on sampled checkpoints.
// Desktop uses it only to skip its own local order experiment or to go straight
// to review. The reducer still re-executes every accepted step.
//
//   node scripts/desktop-apps/profile.ts <package.json> [--write] [--seeds 1,2,3]
//   node scripts/desktop-apps/profile.ts <driver.mjs> [driver arguments] [--out profile.json]
//
// A driver module exports driver(argv) and resolves to { process, build,
// classes, generate, start, write? } where process is a replayableProcess.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { profileCommutation, replayableProcess, reportCard } from '../../packages/wasm-os/src/interaction.ts'

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export interface PortablePackageDoc {
  format: string
  width: number
  height: number
  stateBytes: number
  buttons: string[]
  wasm: string
  profile?: unknown
}

// The build a profile names: the package exactly as package.ts writes it,
// without a profile. Another module, display or button list changes it.
export function profileBuild(doc: PortablePackageDoc) {
  const { profile: _profile, ...rest } = doc
  return sha256(JSON.stringify(rest) + '\n')
}

// The portable ABI's inputs: a tap at a pixel and each declared button.
// Taps try the centre and edges first, then seeded pixels.
export function portableVocabulary({ width, height, buttons }: { width: number, height: number, buttons: string[] }) {
  const classes = [{ name:'Tap', when:[-1, null, null] as (number | null)[], args:['x', 'y'] },
    ...buttons.map((name, i) => ({ name, when:[i + 1, 0, 0] as (number | null)[] }))]
  const edges = [[width >> 1, height >> 1], [0, 0], [width - 1, height - 1], [width >> 1, 0], [0, height >> 1]]
  const generate = (index: number, rand: (n: number) => number, t: number) => index ? (classes[index]?.when.slice() ?? [])
    : [-1, ...(edges[t] ?? [rand(width), rand(height)])]
  return { classes, generate }
}

// Runs the package's step as the runtime does: a fresh instance per input
// over one 64 KiB page holding the previous image. A trap refuses the input.
// The observation is the SHA-256 of the whole image, state and pixels. Cost
// counts steps. The real charge comes from the metered derivation.
export async function portableProcess(doc: PortablePackageDoc, { maxCost = 100_000 } = {}) {
  const { format, width, height, stateBytes, buttons, wasm } = doc
  if (format !== 'chronolog/rgba-wasm/v1' || !Array.isArray(buttons) || typeof wasm !== 'string')
    throw Error('Expected a chronolog/rgba-wasm/v1 package.')
  const length = stateBytes + width * height * 4
  const module = await WebAssembly.compile(Buffer.from(wasm, 'base64'))
  const build = profileBuild(doc)
  const replay = replayableProcess({
    build, surface:'state and pixels', maxCost,
    open: async () => {
      let state!: Uint8Array
      return {
        restore(bytes: Uint8Array) {
          if (bytes.length !== length) throw Error('Unexpected image size.')
          state = Uint8Array.from(bytes)
          return { rest:true, effects:[], cost:0 }
        },
        async apply(input: unknown) {
          const [action, x, y] = input as [number, number, number]
          const memory = new WebAssembly.Memory({ initial:1, maximum:1 })
          new Uint8Array(memory.buffer).set(state)
          const { exports } = await WebAssembly.instantiate(module, { env:{ memory } }) as { exports: { step: (action: number, x: number, y: number) => void } }
          exports.step(action, x, y)
          state = new Uint8Array(memory.buffer.slice(0, length))
          return { rest:true, effects:[], cost:1 }
        },
        observe: () => sha256(state),
        checkpoint: () => state,
        close() {},
      }
    },
  })
  const blank = { build, state:new Uint8Array(length) }
  const { forward } = await replay.experiment({ checkpoint:blank, actions:[[0, 0, 0]], capture:true })
  return { process:replay, build, start:{ build, state:forward.state }, ...portableVocabulary(doc) }
}

export async function profilePackage(doc: PortablePackageDoc, options: Record<string, unknown> = {}) {
  const { process, build, start, classes, generate } = await portableProcess(doc)
  return profileCommutation({ process, build, start, classes, generate, ...options })
}

// The profile goes last so that removing it restores the profiled bytes.
export function withProfile(doc: PortablePackageDoc, profile: unknown) {
  const { profile: _, ...rest } = doc
  return JSON.stringify({ ...rest, profile }) + '\n'
}

interface CommutationProfile {
  build: string
  classes: { name: string }[]
  pairs: { a: number, b: number, outcome: string, when?: unknown, samples: { same: number, different: number, identical: number, skipped: number } }[]
}

function summary(profile: CommutationProfile) {
  const name = (i: number) => profile.classes[i]?.name ?? String(i)
  for (const row of profile.pairs) {
    const { same, different, identical, skipped } = row.samples
    console.log([name(row.a) + ' · ' + name(row.b), row.outcome, ...(row.when ? [JSON.stringify(row.when)] : []),
      `${same} same, ${different} different, ${identical} identical, ${skipped} refused`].join('  '))
  }
  console.log(reportCard({ build:profile.build, profile: profile as unknown as Parameters<typeof reportCard>[0]['profile'] }).commutation)
}

async function main(argv: string[]) {
  const flag = (name: string) => {
    const i = argv.indexOf(name)
    return i < 0 ? undefined : argv.splice(i, 2)[1]
  }
  const write = argv.includes('--write') && argv.splice(argv.indexOf('--write'), 1)
  const seeds = flag('--seeds')?.split(',').map(Number)
  const samples = flag('--samples'), walk = flag('--walk'), out = flag('--out')
  const options = {
    ...(seeds && { seeds }), ...(samples && { samples:Number(samples) }), ...(walk && { walk:Number(walk) }),
  }
  const [target, ...rest] = argv
  if (!target) throw Error('Expected a package.json or a driver module.')
  if (target.endsWith('.mjs') || target.endsWith('.ts')) {
    const { driver } = await import(pathToFileURL(resolve(target)).href)
    const setup = await driver(rest)
    try {
      const profile = await profileCommutation({ ...setup, ...options })
      summary(profile)
      if (out) await writeFile(out, JSON.stringify(profile) + '\n')
    } finally { await setup.close?.() }
    return
  }
  const doc = JSON.parse(await readFile(target, 'utf8'))
  const profile = await profilePackage(doc, options)
  summary(profile)
  if (write) await writeFile(target, withProfile(doc, profile))
  if (out) await writeFile(out, JSON.stringify(profile) + '\n')
}

if (process.argv[1] === import.meta.filename) await main(process.argv.slice(2))
