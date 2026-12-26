#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Which packages of nixpkgs this OS builds itself: `pkg build <attr>` for each, in a scratch OS with the
// image, `nix`, and the build tools that the catalogue has beyond the image, and one line of what came of it.
//   node scripts/self-build.ts [--twice] [--check] [--from-source] [--logs <directory>] [--fuel <n>] <attr>...
// --from-source takes nothing built from nixpkgs' cache, --check runs each package's own tests too. --twice builds each in a second scratch OS too and compares the package refs, which must be the same.
// --logs keeps what each failed or finished build said. Needs the image's files (scripts/fetch-os-image.ts,
// scripts/fetch-clang-image.ts) and the network, for nixpkgs' sources. Exits with 1 if a build was
// refused or two builds of a package differ.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { loadNixCatalogue, provideNixPackages } from '../packages/wasm-os/src/nix-catalogue-node.ts'
import { openScratchLog } from '../packages/wasm-os/src/nix/smoke.ts'
import { createOs } from '../packages/wasm-os/src/os.ts'
import { createPackageBuilder, installPackageBuild, PKG_BUILD_FUEL } from '../packages/wasm-os/src/pkg-build.ts'

const { values, positionals: attrs } = parseArgs({ allowPositionals: true, options: {
  twice: { type: 'boolean', default: false }, check: { type: 'boolean', default: false }, 'from-source': { type: 'boolean', default: false }, logs: { type: 'string' }, fuel: { type: 'string', default: String(PKG_BUILD_FUEL) },
} })
if (!attrs.length) {
  console.error('usage: node scripts/self-build.ts [--twice] [--check] [--from-source] [--logs <directory>] [--fuel <n>] <attr>...')
  process.exit(2)
}
if (values.logs) mkdirSync(values.logs, { recursive: true })

/** What was fetched, so that the second OS gets the same bytes without asking again. */
const fetched: Map<string, Promise<{ status: number, bytes: ArrayBuffer }>> = new Map()
const fetchOnce: typeof fetch = async (url, options) => {
  const key = String(url)
  let got = fetched.get(key)
  if (!got) {
    got = fetch(url, options).then(async response => ({ status: response.status, bytes: await response.arrayBuffer() }))
    fetched.set(key, got)
    got.catch(() => fetched.delete(key))
  }
  const { status, bytes } = await got
  return new Response(status === 204 || status === 304 ? null : bytes.slice(0), { status })
}

async function scratch() {
  const { app } = await openScratchLog(['vfs', 'os/dev'])
  await createOs(app, { name: 'dev' })
  const source = await loadNixCatalogue()
  for (const attr of ['nix', 'cmakeMinimal', 'ninja']) {
    const tool = source.catalogue.packages.find(p => p.attr === attr)
    if (!tool) throw new Error(`the catalogue has no ${attr}`)
    const commands = Object.fromEntries(tool.commands.map(c => [c.name, c.ref]))
    await provideNixPackages(app.cas, source, Object.values(commands))
    const primaryCmd = tool.commands[0]
    if (!primaryCmd) throw new Error(`${attr} has no commands`)
    const installed = await installPackageBuild(app, { name: attr, version: tool.version, ref: primaryCmd.ref, commands } as unknown as Parameters<typeof installPackageBuild>[1])
    if (installed.outcome !== 'accepted') throw new Error(`${attr} was not installed: ${installed.code}`)
  }
  const builder = await createPackageBuilder(app, { approve: () => 'once', fetchFn: fetchOnce, maxFuel: Number(values.fuel),
    onProgress: what => console.error(`  ${what}`) })
  return { app, builder }
}

async function attempt({ builder }: Awaited<ReturnType<typeof scratch>>, attr: string) {
  const started = performance.now()
  const seconds = () => ((performance.now() - started) / 1000).toFixed(0)
  try {
    const built = await builder.build({ attr }, { check: values.check, fromSource: values['from-source'] })
    if (values.logs) writeFileSync(join(values.logs, `${attr}.log`), built.log)
    return { built, line: `built fuel=${(built.fuel / 1e9).toFixed(1)}e9 seconds=${seconds()} commands=${Object.keys(built.commands).join(',')} ref=${built.ref}` }
  } catch (error) {
    const { code = 'ERROR', message, log = '', fuel = 0 } = (error as Error & { code?: string, log?: string, fuel?: number })
    if (values.logs) writeFileSync(join(values.logs, `${attr}.log`), `${log}\n---\n${message}\n${error instanceof Error ? error.stack : ''}`)
    const reason = message.split('\n').find(line => line.trim()) ?? ''
    return { built: null, line: `refused fuel=${(fuel / 1e9).toFixed(1)}e9 seconds=${seconds()} ${code}: ${reason.slice(0, 300)}` }
  }
}

const first = await scratch()
const second = values.twice ? await scratch() : null
let failed = false
for (const attr of attrs) {
  const one = await attempt(first, attr)
  let line = one.line
  failed ||= !one.built
  if (second && one.built) {
    const two = await attempt(second, attr)
    const same = two.built?.built && two.built.ref === one.built.ref
    failed ||= !same
    line += same ? ' second=identical' : two.built ? ` second=DIFFERENT ${one.built.ref} ${two.built.ref}` : ` second: ${two.line}`
  }
  console.log(`${attr} ${line}`)
}
await first.app.close()
await second?.app.close()
process.exit(failed ? 1 : 0)
