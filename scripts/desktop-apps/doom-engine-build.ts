// SPDX-License-Identifier: MIT
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { captureModule } from './emport/embed.ts'
import { ownedTempDir } from '../owned-temp-dir.ts'

const execFile = promisify(execFileCallback)
const revision = 'e257a09527062bfb986b6e5e0780839b6cbd5b71'
const url = `https://codeload.github.com/ozkl/doomgeneric/tar.gz/${revision}`
const expected = '26f8f60daa6c6e4d3c01e5eac9fb700d592dede803d13ac848154ff356b2a2e7'
export const sdk = '4.0.20 (6913738ec5371a88c4af5a80db0ab42bad3de681)'
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function once(text: string, fragment: string, replacement: string) {
  const i = text.indexOf(fragment)
  if (i < 0 || text.indexOf(fragment, i + fragment.length) >= 0) throw Error(`Upstream port marker changed ${fragment}`)
  return text.slice(0, i) + replacement + text.slice(i + fragment.length)
}

async function patch(source: string) {
  const main = join(source, 'd_main.c')
  let text = await readFile(main, 'utf8')
  text = once(text, '    main_loop_started = true;\n\n    TryRunTics();',
    '    main_loop_started = true;\n    singletics = true; /* The browser supplies each complete 35 Hz input pair. */')
  text = once(text, '    V_RestoreBuffer();\n    R_ExecuteSetViewSize();',
    '    V_RestoreBuffer();\n    R_SetViewSize(11, 0);\n    R_ExecuteSetViewSize();')
  text = once(text, '    doomgeneric_Tick();\n}', '}')
  await writeFile(main, text)
  const net = join(source, 'd_net.c')
  text = await readFile(net, 'utf8')
  text = once(text, '    LoadGameSettings(&settings);',
    '    LoadGameSettings(&settings);\n    netgame = true;\n' +
    '    { extern int chronolog_seats; for (int i = 0; i < MAXPLAYERS; ++i) playeringame[i] = i < chronolog_seats; }')
  await writeFile(net, text)
  // Each sound the game starts is reported to the port, which lists the tick's sounds for the
  // page to play (doom-engine-port.c chronolog_sound). The game itself still runs without sound.
  const sound = join(source, 's_sound.c')
  text = await readFile(sound, 'utf8')
  text = once(text, '    sfx = &S_sfx[sfx_id];\n',
    '    sfx = &S_sfx[sfx_id];\n    { extern void chronolog_sound(const void *, const sfxinfo_t *); chronolog_sound(origin, sfx); }\n')
  await writeFile(sound, text)

  const save = join(source, 'p_saveg.c')
  text = await readFile(save, 'utf8')
  text = once(text, 'boolean savegame_error;', `boolean savegame_error;

/* Hash the native save fields without using a file or allocator addresses. */
static boolean chronolog_hashing;
static uint64_t chronolog_hash;
static unsigned long chronolog_position;
extern int prndindex;
extern gameaction_t gameaction;`)
  text = once(text, 'static void saveg_write8(byte value)\n{', `static void saveg_write8(byte value)
{
    if (chronolog_hashing) {
        chronolog_hash = (chronolog_hash ^ value) * UINT64_C(1099511628211);
        ++chronolog_position;
        return;
    }`)
  const start = text.indexOf('static void saveg_write_pad(void)')
  const pad = text.indexOf('pos = ftell(save_stream);', start)
  if (start < 0 || pad < 0) throw Error('Upstream save padding changed')
  text = text.slice(0, pad) + 'pos = chronolog_hashing ? chronolog_position : ftell(save_stream);' + text.slice(pad + 'pos = ftell(save_stream);'.length)
  text = once(text, '    saveg_write32((intptr_t) p);', `    if (chronolog_hashing) {
        int index = 1;
        for (thinker_t *th = thinkercap.next; th != &thinkercap; th = th->next, ++index) {
            if ((void *)th == p) {
                saveg_write32(index);
                return;
            }
        }
        saveg_write32(0);
        return;
    }
    saveg_write32((intptr_t) p);`)
  text = once(text, '    saveg_write32(str->validcount);',
    '    saveg_write32(chronolog_hashing ? 0 : str->validcount);')
  text = once(text, 'saveg_write16(li->flags);',
    'saveg_write16(chronolog_hashing ? li->flags & ~ML_MAPPED : li->flags);')
  text += `
uint64_t chronolog_digest(void)
{
    chronolog_hashing = true;
    chronolog_hash = UINT64_C(14695981039346656037);
    chronolog_position = 0;
    saveg_write32(gametic);
    saveg_write32(gamestate);
    saveg_write32(gameaction);
    saveg_write32(gameepisode);
    saveg_write32(gamemap);
    saveg_write32(gameskill);
    saveg_write32(leveltime);
    saveg_write32(prndindex);
    P_ArchivePlayers();
    if (gamestate == GS_LEVEL) {
        P_ArchiveWorld();
        for (int i = 0; i < numsectors; ++i) {
            saveg_write32(sectors[i].floorheight);
            saveg_write32(sectors[i].ceilingheight);
        }
        P_ArchiveThinkers();
        P_ArchiveSpecials();
    }
    chronolog_hashing = false;
    return chronolog_hash;
}
`
  await writeFile(save, text)
}

export async function buildDoomEngine(out: string, template?: string) {
  const output = resolve(out)
  const work = ownedTempDir('chronolog-doom-engine-')
  try {
    const { stdout } = await execFile('emcc', ['--version'])
    if (!(stdout.split('\n')[0] ?? '').endsWith(sdk)) throw Error(`Activate Emscripten ${sdk}`)
    const archive = join(work, 'doomgeneric-source.tar.gz')
    if (process.env.CHRONOLOG_DOOM_SOURCE) await copyFile(process.env.CHRONOLOG_DOOM_SOURCE, archive)
    else await execFile('curl', ['--fail', '--location', '--retry', '3', '--max-time', '60', '--silent', '--show-error', '--output', archive, url])
    if (sha(await readFile(archive)) !== expected) throw Error('Doomgeneric source SHA-256 mismatch')
    const source = join(work, 'upstream')
    await mkdir(source)
    await execFile('tar', ['-xzf', archive, '--strip-components=1', '-C', source])
    const engine = join(source, 'doomgeneric')
    await patch(engine)
    const make = await readFile(join(engine, 'Makefile.emscripten'), 'utf8')
    const names = /^SRC_DOOM = (.+)$/m.exec(make)?.[1]?.split(' ').map(name => name.replace(/\.o$/, '.c'))
    if (!names?.includes('doomgeneric_emscripten.c')) throw Error('Missing Doomgeneric compilation units')
    const compile = names.filter(name => !['doomgeneric_emscripten.c', 'i_sdlmusic.c', 'i_sdlsound.c', 'mus2mid.c'].includes(name))
    await copyFile(join(import.meta.dirname, 'doom-engine-port.c'), join(engine, 'chronolog-port.c'))
    const built = join(work, 'engine.mjs')
    await execFile('emcc', ['-O2', '-Wno-implicit-function-declaration', '-Wno-int-conversion', '-fno-strict-aliasing',
      '-DDOOMGENERIC_RESX=320', '-DDOOMGENERIC_RESY=200', '--no-entry', '-sMODULARIZE=1', '-sEXPORT_ES6=1',
      '-sEXPORT_NAME=createDoomModule', '-sENVIRONMENT=web,worker,node', '-sWASM_BIGINT=1',
      '-sALLOW_MEMORY_GROWTH=1', '-sINITIAL_MEMORY=67108864', '-sFORCE_FILESYSTEM=1',
      '-sEXPORTED_FUNCTIONS=_chronolog_start,_chronolog_tick,_chronolog_frame,_chronolog_player,_chronolog_digest,_chronolog_sounds,_chronolog_sound_name',
      '-sEXPORTED_RUNTIME_METHODS=FS,HEAPU8,HEAP32', '-o', built, ...compile, 'chronolog-port.c'], { cwd: engine })
    // The capture embeds the Wasm with its mutable globals exported, so one
    // file still carries the engine and save() can copy its whole state.
    const { text } = captureModule({ glue: await readFile(built, 'utf8'), wasm: await readFile(join(work, 'engine.wasm')), name: 'doomWasm' })
    const runtime = stripTypeScriptTypes(await readFile(join(import.meta.dirname, 'doom-engine-runtime.ts'), 'utf8'), { mode: 'strip' })
    const module = Buffer.from(text + runtime)
    const sourceFiles = ['doom-engine-build.ts', 'doom-engine-port.c', 'doom-engine-runtime.ts',
      'emport/capture.ts', 'emport/classify.ts', 'emport/embed.ts', 'emport/wasm.ts']
    const releaseSource = join(work, 'doom-source')
    await mkdir(join(releaseSource, 'emport'), { recursive: true })
    for (const name of sourceFiles) await copyFile(join(import.meta.dirname, name), join(releaseSource, name))
    await copyFile(archive, join(releaseSource, 'doomgeneric-source.tar.gz'))
    await copyFile(join(source, 'LICENSE'), join(releaseSource, 'GPL-2.0.txt'))
    const emscriptenRoot = (await execFile('em-config', ['EMSCRIPTEN_ROOT'])).stdout.trim()
    const notices = await Promise.all(['LICENSE', 'AUTHORS', 'system/lib/libc/musl/COPYRIGHT', 'system/lib/compiler-rt/LICENSE.TXT']
      .map(file => readFile(join(emscriptenRoot, file), 'utf8')))
    await writeFile(join(releaseSource, 'EMSCRIPTEN-NOTICES.txt'), notices.join('\n----------------------------------------\n\n'))
    await writeFile(join(releaseSource, 'BUILD-CHRONOLOG.txt'), `Doomgeneric ${revision}\nUpstream archive SHA-256 ${expected}\nEmscripten ${sdk}\n\nActivate the pinned SDK and run node doom-engine-build.mjs ./build.\nThe embedded upstream archive is used automatically in this source bundle.\nFreedoom is separate and is not included in this archive.\n`)
    const tar = join(work, 'doom-source.tar')
    await execFile('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
      '-cf', tar, '-C', work, 'doom-source'])
    const sourceBytes = await readFile(tar)
    const packedSources = gzipSync(sourceBytes, { level: 9 })
    await mkdir(output, { recursive: true })
    await Promise.all([
      writeFile(join(output, 'engine.mjs'), module),
      writeFile(join(output, 'doom-source.tar.gz'), packedSources),
      copyFile(archive, join(output, 'doomgeneric-source.tar.gz')),
      copyFile(join(source, 'LICENSE'), join(output, 'GPL-2.0.txt')),
      copyFile(join(releaseSource, 'EMSCRIPTEN-NOTICES.txt'), join(output, 'EMSCRIPTEN-NOTICES.txt')),
    ])
    if (template) {
      await mkdir(template, { recursive: true })
      await Promise.all([
        writeFile(join(template, 'doom-engine.mjs'), module),
        writeFile(join(template, 'doom-engine.json'), JSON.stringify({ digest: sha(module) }) + '\n'),
        writeFile(join(template, 'doom-source.json'), JSON.stringify({ digest: sha(sourceBytes), data: packedSources.toString('base64') }) + '\n'),
      ])
    }
  } finally { await rm(work, { recursive: true, force: true }) }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [out = fileURLToPath(new URL('../../artifacts/desktop/doom-engine', import.meta.url)), template] = process.argv.slice(2)
  if (!process.env.CHRONOLOG_DOOM_SOURCE) {
    const included = join(import.meta.dirname, 'doomgeneric-source.tar.gz')
    try { await readFile(included); process.env.CHRONOLOG_DOOM_SOURCE = included } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  await buildDoomEngine(out, template)
}
