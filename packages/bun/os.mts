// os.mts <bun.wasm> <folder for its job form> [-p name=folder]… [-e NAME=value]… [-t seconds] [-w path=text]… [-r path]… [-u text] [-i text]… [-s site.mts] [-x folder of @xterm/headless] -- <arguments of bun>: Bun as a job that stops and goes on, in an OS
// without an image, and a device that answers its requests to other hosts from the site below. For whoever works on the port. A folder is at /pkg/<name>/lib; each -i is typed
// once the program waits, after -u only when that was printed since the last one; -w writes a file of the drive (/mnt), -r prints one at the end; a file of -s gives another site, a `fetch` as its default;
// -c gives it the commands of the OS's shell, whose program is that file; -b <name>=<file> one more command, a program or an executable (what starts Linux executables: ld.so=<chronolog-tools.wasm>); -x answers what a program asks of its terminal, looks for the text of -u on the screen, and prints the screen when it is typed at and at the end. The outside test: … -p test=packages/bun/port/test -- /pkg/test/lib/outside.ts
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseCasRef, putPackageDag, putTreeDag, readBlobDag } from '@chronolog/peer-session/kernel'
import { continuationFile, readContinuationFile, type ContinuationManifest } from '../wasm-os/src/continuation-file.ts'
import { putJobProgram } from '../wasm-os/src/jobs.ts'
import { createOutside } from '../wasm-os/src/outside.ts'
import { createProcTreeDriver } from '../wasm-os/src/proc-tree.ts'
import { jobProgram } from '../image/program.ts'
import { openJobOs, plain, TTY } from '../../tests/job-helpers.ts'

const argv = process.argv.slice(2), file = argv.shift() ?? '', forms = argv.shift() ?? '', folders: [string, string][] = [], typed: { text: string, after: string }[] = [], files: [string, string][] = [], wanted: string[] = [], commandFiles: [string, string][] = []
const SHELL_COMMANDS = ['sh', 'bash', 'ls', 'cat', 'echo', 'pwd', 'printf', 'grep', 'rg', 'find', 'head', 'tail', 'wc', 'sort', 'sed', 'awk', 'mkdir', 'rm', 'cp', 'mv', 'touch', 'chmod', 'env', 'which', 'uname', 'date', 'true', 'false', 'test', 'sleep', 'tr', 'cut', 'git', 'ps', 'xargs', 'diff']
const env: Record<string, string> = { HOME: '/tmp', PATH: '/bin' }
let limit = 300, own = '', until = '', emulator = '', shell = ''
const pair = (text: string): [string, string] => { const at = text.indexOf('='); return [text.slice(0, at), text.slice(at + 1)] }
while (argv.length > 0 && argv[0] !== '--') {
  const option = argv.shift(), value = argv.shift() ?? ''
  if (option === '-p') folders.push(pair(value))
  else if (option === '-e') { const [name, is] = pair(value); env[name] = is } else if (option === '-t') limit = Number(value)
  else if (option === '-s') own = value
  else if (option === '-x') emulator = value
  else if (option === '-c') shell = value
  else if (option === '-b') commandFiles.push(pair(value))
  else if (option === '-w') files.push(pair(value))
  else if (option === '-r') wanted.push(value)
  else if (option === '-u') until = value
  else if (option === '-i') { typed.push({ text: JSON.parse(`"${value}"`) as string, after: until }); until = '' }
  else throw new Error(`no option ${option ?? ''}`)
}
argv.shift()

// The form is made once for a program
const bytes = new Uint8Array(readFileSync(file)), form = join(forms, createHash('sha256').update(bytes).digest('hex').slice(0, 16)), maxMemoryBytes = 2048 * 1048576
if (!existsSync(`${form}.json`)) {
  mkdirSync(forms, { recursive: true })
  const made = continuationFile(await jobProgram(bytes, { maxMemoryBytes }))
  writeFileSync(`${form}.wasm`, made.wasm)
  writeFileSync(`${form}.json`, JSON.stringify(made.manifest))
}
const program = readContinuationFile(JSON.parse(readFileSync(`${form}.json`, 'utf8')) as ContinuationManifest, new Uint8Array(readFileSync(`${form}.wasm`)))

/** The site: what it is asked, and answers of every shape. */
const made: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input), headers = new Headers(init?.headers), made = { headers: { 'x-made': 'yes' } }
  const parts = (texts: string[], breaks = false): ReadableStream<Uint8Array> => {
    let n = 0
    return new ReadableStream({ async pull(to) {
      const text = texts[n++]
      if (text === undefined) { if (breaks) to.error(new Error('broken off')); else to.close(); return }
      if (n > 1) await new Promise(done => setTimeout(done, 200))
      to.enqueue(new TextEncoder().encode(text))
    } })
  }
  if (process.env.SHOW !== undefined) console.error(`-> ${init?.method ?? 'GET'} ${url.href}`)
  switch (url.pathname) {
    case '/echo': return Response.json({ method: init?.method ?? 'GET', url: url.href, key: headers.get('x-key') ?? undefined, body: init?.body ? await new Response(init.body).text() : undefined }, made)
    case '/missing': return new Response('not here', { status: 404, ...made })
    case '/empty': return new Response(null, made)
    case '/parts': return new Response(parts(['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n']), made)
    case '/broken': return new Response(parts(['begun'], true), made)
    case '/large': return new Response(Uint8Array.from({ length: 2_000_000 }, (_, n) => n % 251), made)
    default: return new Response('no such page', { status: 404 })
  }
}

const site = own === '' ? made : (await import(pathToFileURL(resolvePath(own)).href) as { default: typeof fetch }).default
const ended: (() => unknown)[] = [], refused = (origin: string): boolean => origin === 'https://refused.test'
const os = await openJobOs({ after: run => { ended.push(run) } }, async cas => {
  const packages: Record<string, string> = {}
  for (const [name, folder] of folders) {
    const files: Record<string, Uint8Array> = {}
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) if (entry.isFile()) { const path = join(entry.parentPath, entry.name); files[path.slice(join(folder).length).replace(/^\//u, '')] = new Uint8Array(readFileSync(path)) }
    const { ref: libRoot } = await putTreeDag(cas, files, 'public')
    packages[name] = (await putPackageDag(cas, { runtime: 'wasi-proc-v3', files: { 'bin/none.wasm': Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]) }, tool: { bin: { [name]: 'bin/none.wasm' }, libRoot } } as never, 'public')).ref
  }
  const commands = shell === '' ? null : new Uint8Array(readFileSync(shell))
  // By the file bin/sh.wasm the shell knows its own commands
  if (commands !== null) for (const name of SHELL_COMMANDS) packages[name] = (await putPackageDag(cas, { runtime: 'wasi-proc-v3', files: { 'bin/sh.wasm': commands }, tool: { bin: { [name]: 'bin/sh.wasm' } } } as never, 'public')).ref
  for (const [name, path] of commandFiles) packages[name] = (await putPackageDag(cas, { runtime: 'wasi-proc-v3', files: { [`bin/${name}`]: new Uint8Array(readFileSync(path)) }, tool: { bin: { [name]: `bin/${name}` } } } as never, 'public')).ref
  return { bun: await putJobProgram(cas, program, { maxFuel: 1e14, packages }) }
}, { apart: true })
const outside = createOutside(os.app, { owner: 'alice', fetchFn: process.env.REAL === undefined ? site : fetch, approve: ({ origin }) => refused(origin) ? 'denied' : 'origin', onError: error => { console.error('request:', error) } })
outside.start()
for (const [path, text] of files) await os.writeFile(path, text)
// Steps it as a page does
const driver = createProcTreeDriver(os.app, { topic: 'procs', onError: error => { console.error('step:', error) } })
driver.start()
/** What is used of `@xterm/headless`. */
interface Screen { write(text: string, done: () => void): void; onData(heard: (answer: string) => void): void; readonly buffer: { readonly active: { readonly baseY: number; getLine(y: number): { translateToString(trim: boolean): string } | undefined } } }
const answers: string[] = []
const screen = emulator === '' ? null : new (createRequire(import.meta.url)(resolvePath(emulator)) as { Terminal: new (options: object) => Screen }).Terminal({ ...TTY, allowProposedApi: true })
screen?.onData(answer => { answers.push(answer) })
const lines = (): string => screen === null ? '' : Array.from({ length: TTY.rows }, (_, y) => screen.buffer.active.getLine(screen.buffer.active.baseY + y)?.translateToString(true) ?? '').join('\n').trimEnd()
const show = (when: string): void => { if (screen !== null) console.log(`-- ${((Date.now() - started) / 1000).toFixed(1)} s, ${when}\n${lines()}`) }
const pid = 'bun', started = Date.now()
let row = await os.exec(['bun', ...argv], pid, { env, permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } }), shown = 0, heard = 0
for (;;) {
  const out = String(row?.stdout ?? '') + String(row?.stderr ?? '')
  if (out.length > shown) {
    const text = out.slice(shown)
    shown = out.length
    if (process.env.RAW !== undefined) console.error('RAW', JSON.stringify(text))
    if (screen === null) process.stdout.write(text); else await new Promise<void>(done => { screen.write(text, done) })
  }
  if (!row || row.status === 'exited' || row.status === 'killed') break
  if (Date.now() - started > limit * 1000) { console.error(`still ${row.status} (${String(row.waitReason)}) after ${limit} s`); break }
  const next = typed[0]
  if (answers.length > 0) {
    const text = answers.splice(0).join('')
    if (process.env.RAW !== undefined) console.error('ANSWERED', JSON.stringify(text))
    await os.send(pid, text)
  } else if (next !== undefined && row.waitReason === 'input' && !('exchanges' in row) && (screen === null ? plain(out.slice(heard)) : lines()).includes(next.after)) {
    show(`typed ${JSON.stringify(next.text)}`)
    typed.shift()
    heard = out.length
    await os.send(pid, next.text)
  }
  else await new Promise(resolve => setTimeout(resolve, 20))
  row = await os.proc(pid)
}
show('at the end')
for (const path of wanted) {
  // A larger file comes as a reference
  const got = await os.file(path).catch((error: unknown) => ({ text: String(error) })) as { text?: string, ref?: string } | null
  console.log(`-- ${path}\n${got?.text ?? (got?.ref === undefined ? 'not there' : new TextDecoder().decode(await readBlobDag(os.app.cas, parseCasRef(got.ref), 'public') ?? undefined))}`)
}
const code = row?.status === 'exited' ? row.exitCode ?? 1 : 1
console.error(`[${code}] ${((Date.now() - started) / 1000).toFixed(1)} s, ${String(row?.step)} steps, fuel ${String(row?.fuelUsed)}`)
driver.stop()
outside.stop()
for (const run of ended.reverse()) await run()
process.exit(code)
