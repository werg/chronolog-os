// SPDX-License-Identifier: MIT
// The same recipe gives the same package in every OS: two packages are compiled in two OSes that have
// nothing in common but the image, and their content roots compared. A build is claimed under its
// derivation (docs/NIX_DERIVATION_ARCHITECTURE.md "Building a package"), so two devices must agree.
// Needs the image's C/C++ toolchain, as clang.test.mjs does.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, osImageRoot } from '../packages/wasm-os/src/os.mjs'
import { openSandbox } from '../packages/wasm-os/src/sandbox.mjs'
import { openScratchLog } from '../packages/wasm-os/src/nix/smoke.mjs'
import { buildPackage } from '../packages/wasm-os/src/pkg-build.mjs'

/** A plan as `nix build --plan` writes it, of one derivation. @param {string} name @param {string} seed @param {Record<string, string>} env @param {string} script */
function planOf(name, seed, env, script) {
  const out = `/nix/store/${seed.repeat(32)}-${name}-1.0`, text = (/** @type {string} */ value) => JSON.stringify(value)
  const all = Object.entries({ ...env, out, pname: name, version: '1.0' }).map(([key, value]) => `(${text(key)},${text(value)})`).join(',')
  return JSON.stringify({ format: 'chronolog-nix-plan/v1', roots: [`${out}.drv`], packages: {}, sources: {},
    derivations: { [`${out}.drv`]: `Derive([("out",${text(out)},"","")],[],[],"x86_64-linux","/bin/sh",[${text('-ec')},${text('export PATH=/pkg:/bin; ' + script)}],[${all}])` } })
}

// What the two builds differ in, nixpkgs' stdenv keeps out of a package with SOURCE_DATE_EPOCH
const PLAIN = {
  main: '#include <stdio.h>\nint twice(int);\nint main(void) { printf("%s %s %s %d\\n", __DATE__, __TIME__, __FILE__, twice(21)); return 0; }\n',
  twice: 'int twice(int n) { return 2 * n; }\n',
}
const COMPILE = 'printf %s "$main" > main.c; printf %s "$twice" > twice.c; cc -g -O2 -c twice.c; ar rcs libtwice.a twice.o; cc -g -O2 -o plain main.c libtwice.a; mkdir -p $out/bin; cp plain $out/bin/plain'
const GENERATED = {
  grammar: '%{\n#include <stdio.h>\n#include <stdlib.h>\nint yylex(void);\nvoid yyerror(const char *s) { fprintf(stderr, "%s\\n", s); exit(1); }\n%}\n%token NUMBER\n%left \'+\'\n%left \'*\'\n%%\nline: sum { printf("%d\\n", $1); };\nsum: sum \'+\' sum { $$ = $1 + $3; } | sum \'*\' sum { $$ = $1 * $3; } | NUMBER;\n%%\nint main(int argc, char **argv) { if (argc > 1) { puts("calc 1.0"); return 0; } return yyparse(); }\n',
  scanner: '#include <stdio.h>\n#include <stdlib.h>\n#include "parse.tab.h"\nextern int yylval;\nstatic char text[4096], *next;\nint yylex(void) {\n  if (!next) { text[fread(text, 1, sizeof text - 1, stdin)] = 0; next = text; }\n  char *YYCURSOR = next, *start;\n  for (;;) {\n    start = YYCURSOR;\n/*!re2c\n    re2c:define:YYCTYPE = "unsigned char";\n    re2c:yyfill:enable = 0;\n    [0-9]+ { yylval = atoi(start); next = YYCURSOR; return NUMBER; }\n    [+*] { next = YYCURSOR; return *start; }\n    [ \\n] { continue; }\n    * { return 0; }\n*/\n  }\n}\n',
  makefile: 'calc: parse.tab.o scan.o\n\tcc -o $@ $^\nparse.tab.c parse.tab.h: parse.y\n\tbison -d parse.y\nscan.c: scan.re parse.tab.h\n\tre2c -o $@ scan.re\n%.o: %.c\n\tcc -O2 -c -o $@ $<\n',
}
const MAKE = 'printf %s "$grammar" > parse.y; printf %s "$scanner" > scan.re; printf %s "$makefile" > Makefile; make -j4; mkdir -p $out/bin; cp calc $out/bin/calc'

// `buildPackage` installs what it built: `plain` replaces the one before it
const plans = {
  dated: planOf('plain', '3', PLAIN, COMPILE),
  plain: planOf('plain', '1', { ...PLAIN, SOURCE_DATE_EPOCH: '315532800' }, COMPILE),
  calc: planOf('calc', '2', { ...GENERATED, SOURCE_DATE_EPOCH: '315532800' }, MAKE),
}

/** Builds every plan in an OS of its own. */
async function buildAll() {
  const { app } = await openScratchLog(['vfs', 'os/dev'])
  try {
    await createOs(app, { name: 'dev', image: (await osImageRoot(app.cas, { exceptions: 'wasm-eh-v1' })).ref, exceptions: 'wasm-eh-v1' })
    const sandbox = await openSandbox(app, { name: 'dev' })
    /** @type {Record<string, string>} */
    const refs = {}
    for (const [name, plan] of Object.entries(plans)) {
      await sandbox.fs.write(`/mnt/${name}.json`, plan)
      const built = await buildPackage(app, { plan: `/mnt/${name}.json` }, { approve: () => assert.fail('nothing is downloaded') })
      assert.equal(built.built, true, name)
      refs[name] = built.ref
    }
    return { refs, says: (await sandbox.exec('plain; echo "2 + 4 * 10" | calc')).stdout }
  } finally { await app.close() }
}

test('a package built from the same recipe in two OSes is the same, byte for byte', { timeout: 1_200_000 }, async () => {
  const first = await buildAll(), second = await buildAll()
  assert.equal(first.says, 'Jan  1 1980 00:00:00 main.c 42\n42\n')
  assert.deepEqual([second.refs.plain, second.refs.calc], [first.refs.plain, first.refs.calc])
  // And one that writes down when it was built is not: the comparison would show it
  assert.notEqual(second.refs.dated, first.refs.dated)
})
