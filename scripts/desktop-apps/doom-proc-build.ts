// SPDX-License-Identifier: MIT
// Builds Freedoom as an ordinary WASI program (doom-proc-main.c over doom-proc-port.c and live-proc.c)
// from a pinned Doomgeneric source with a pinned compiler (wasi-sdk.ts). The same inputs give the same bytes.
//
//   node scripts/desktop-apps/doom-proc-build.ts [out]     (artifacts/desktop/freedoom-proc)
//
// CHRONOLOG_DOOM_SOURCE names a copy of the source archive, to build without a download.
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { ownedTempDir } from '../owned-temp-dir.ts'
import { clang, sdk } from './wasi-sdk.ts'

const execFile = promisify(execFileCallback)
const revision = 'e257a09527062bfb986b6e5e0780839b6cbd5b71'
const url = `https://codeload.github.com/ozkl/doomgeneric/tar.gz/${revision}`
const expected = '26f8f60daa6c6e4d3c01e5eac9fb700d592dede803d13ac848154ff356b2a2e7'
const flags = ['-std=gnu11', '-Wno-everything', '-fno-strict-aliasing',
  '-DDOOMGENERIC_RESX=320', '-DDOOMGENERIC_RESY=200', '-D_WASI_EMULATED_SIGNAL', '-lwasi-emulated-signal',
  '-Wl,-z,stack-size=262144', '-Wl,--wrap=__wasi_fd_write', '-Wl,--wrap=M_MakeDirectory']
/** This program's own files. */
const own = ['doom-proc-main.c', 'doom-proc-port.c', 'doom-proc.h', 'live-proc.c', 'live-proc.h']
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
  // page to play (doom-proc-port.c chronolog_sound). The game itself still runs without sound.
  const sound = join(source, 's_sound.c')
  text = await readFile(sound, 'utf8')
  text = once(text, '    sfx = &S_sfx[sfx_id];\n',
    '    sfx = &S_sfx[sfx_id];\n    { extern void chronolog_sound(const void *, const sfxinfo_t *); chronolog_sound(origin, sfx); }\n')
  await writeFile(sound, text)

  // The program writes the picture as palette indexes, so it reads the palette the game set.
  const video = join(source, 'i_video.c')
  text = await readFile(video, 'utf8')
  text = once(text, 'static struct color colors[256];', 'struct color colors[256];')
  // ...from I_VideoBuffer, so the engine's copy of each picture into an RGBA buffer is left out.
  text = once(text, '    /* DRAW SCREEN */\n', '    return; /* the program reads I_VideoBuffer itself */\n    /* DRAW SCREEN */\n')
  await writeFile(video, text)

  // The WAD is read whole, once, into memory of its own that nothing writes (whole 64 KiB pages):
  // lumps are used where they lie, never copied into the zone, and no tic reads the file.
  const wadFile = join(source, 'w_file_stdc.c')
  text = await readFile(wadFile, 'utf8')
  text = once(text, '    result->wad.mapped = NULL;\n    result->wad.length = M_FileLength(fstream);\n', `    result->wad.length = M_FileLength(fstream);
    {
        extern void *aligned_alloc(size_t, size_t);
        extern void I_Error(char *, ...);
        const size_t length = result->wad.length, room = (length + 65535) & ~(size_t)65535;
        result->wad.mapped = aligned_alloc(65536, room);
        if (!result->wad.mapped || fread(result->wad.mapped, 1, length, fstream) != length) I_Error("Cannot read the WAD");
    }
`)
  text = once(text, `    fseek(stdc_wad->fstream, offset, SEEK_SET);

    // Read into the buffer.

    result = fread(buffer, 1, buffer_len, stdc_wad->fstream);
`, `    (void)stdc_wad;
    result = offset >= wad->length ? 0 : wad->length - offset;
    if (result > buffer_len) result = buffer_len;
    __builtin_memcpy(buffer, wad->mapped + offset, result);
`)
  await writeFile(wadFile, text)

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

/** The pinned Doomgeneric source below `work`: its archive, and unpacked in `upstream`. */
async function upstream(work: string) {
  const archive = join(work, 'doomgeneric-source.tar.gz'), source = join(work, 'upstream')
  if (process.env.CHRONOLOG_DOOM_SOURCE) await copyFile(process.env.CHRONOLOG_DOOM_SOURCE, archive)
  else await execFile('curl', ['--fail', '--location', '--retry', '3', '--max-time', '60', '--silent', '--show-error', '--output', archive, url])
  if (sha(await readFile(archive)) !== expected) throw Error('Doomgeneric source SHA-256 mismatch')
  await mkdir(source)
  await execFile('tar', ['-xzf', archive, '--strip-components=1', '-C', source])
  return { archive, source }
}

/** The program is GPL: its licence, and the corresponding source that goes with it. */
export async function doomProcSource(): Promise<{ license: Buffer, source: Buffer }> {
  const work = ownedTempDir('chronolog-doom-source-')
  try {
    const { archive, source } = await upstream(work)
    const release = join(work, 'freedoom-source'), scripts = join(release, 'scripts/desktop-apps')
    await mkdir(scripts, { recursive: true })
    for (const name of ['doom-proc-build.ts', 'wasi-sdk.ts', ...own]) await copyFile(join(import.meta.dirname, name), join(scripts, name))
    await copyFile(join(import.meta.dirname, '../owned-temp-dir.ts'), join(release, 'scripts/owned-temp-dir.ts'))
    await copyFile(archive, join(release, 'doomgeneric-source.tar.gz'))
    await copyFile(join(source, 'LICENSE'), join(release, 'GPL-2.0.txt'))
    await writeFile(join(release, 'BUILD-CHRONOLOG.txt'), `Doomgeneric ${revision}\nUpstream archive SHA-256 ${expected}\nwasi-sdk ${sdk.join(', ')}\n\nSet WASI_SDK_PATH and run\n  CHRONOLOG_DOOM_SOURCE=$PWD/doomgeneric-source.tar.gz node scripts/desktop-apps/doom-proc-build.ts ./build\nFreedoom is separate and is not included in this archive.\n`)
    const tar = join(work, 'freedoom-source.tar')
    await execFile('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--mode=u=rwX,go=rX',
      '--format=gnu', '-cf', tar, '-C', work, 'freedoom-source'])
    return { license: await readFile(join(source, 'LICENSE')), source: gzipSync(await readFile(tar), { level: 9 }) }
  } finally { await rm(work, { recursive: true, force: true }) }
}

export async function buildDoomProc(out: string): Promise<{ path: string, bytes: number, digest: string }> {
  const work = ownedTempDir('chronolog-doom-proc-')
  try {
    const { source } = await upstream(work)
    const engine = join(source, 'doomgeneric'), built = join(engine, 'freedoom.wasm')
    await patch(engine)
    const make = await readFile(join(engine, 'Makefile.emscripten'), 'utf8')
    const names = /^SRC_DOOM = (.+)$/m.exec(make)?.[1]?.split(' ').map(name => name.replace(/\.o$/, '.c'))
    if (!names?.includes('doomgeneric_emscripten.c')) throw Error('Missing Doomgeneric compilation units')
    const compile = names.filter(name => !['doomgeneric_emscripten.c', 'i_sdlmusic.c', 'i_sdlsound.c', 'mus2mid.c'].includes(name))
    for (const name of own) await copyFile(join(import.meta.dirname, name), join(engine, name))
    await clang(engine, [...flags, '-o', built, ...compile, ...own.filter(name => name.endsWith('.c'))])
    const program = await readFile(built), path = join(resolve(out), 'freedoom.wasm')
    await mkdir(resolve(out), { recursive: true })
    await writeFile(path, program)
    return { path, bytes: program.length, digest: sha(program) }
  } finally { await rm(work, { recursive: true, force: true }) }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [out = fileURLToPath(new URL('../../artifacts/desktop/freedoom-proc', import.meta.url))] = process.argv.slice(2)
  const built = await buildDoomProc(out)
  console.log(`Freedoom WASI program ${built.path} · ${built.bytes} bytes · sha256 ${built.digest}`)
}
