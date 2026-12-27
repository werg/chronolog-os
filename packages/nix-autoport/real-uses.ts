// SPDX-License-Identifier: MIT
// A real use of every converted package, with the result it must give: `--version` starting proves
// little (zip once started and refused every archive; gunzip compressed). scripts/real-uses.ts runs
// these; scripts/build-nix-catalogue.ts admits only a package whose uses all pass, and of it only
// the commands that a use names.
//
// A script names a converted command as `/bin/<command>`; every other command is a builtin of the OS
// shell. It starts in an empty folder of the drive whose path has a space, with FILES beside it. `stdout` is what the native build of
// the same nixpkgs package prints (`scripts/real-uses.ts --native <attr>` compares); `native` says
// why there is nothing to compare with.

export interface ScriptUse {
  does: string
  sh: string
  stdout: string
  needs?: readonly string[] // commands that the programs start themselves
  native?: string // why the native build prints something else, or cannot run this
}
/**
 * A terminal session on an OS with a drive at /mnt: `before` runs in the shell, then `argv` in the
 * terminal, taking one of `keys` each time it waits; then `after` prints `stdout`.
 */
export interface TerminalUse {
  does: string
  argv: readonly string[]
  keys: readonly string[]
  exitCode?: number // unless 0
  shows: readonly RegExp[] // what the screen showed, escape sequences as spaces
  before?: string
  after?: string
  stdout?: string
}
export type RealUse = ScriptUse | TerminalUse

const sh = String.raw

/** A tenth of a second of a tone: 22050 samples a second, one channel, 16 bits. */
function wav() {
  const samples = 2205, out = Buffer.alloc(44 + samples * 2)
  out.write('RIFF'); out.writeUInt32LE(36 + samples * 2, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(22050, 24); out.writeUInt32LE(44100, 28)
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(8000 * Math.sin(i / 8)), 44 + i * 2)
  return out.toString('base64')
}
/**
 * Files a script finds beside it when it names them, in base64: a 16x16 gradient as PNG, JPEG and a
 * GIF of two frames, a cabinet and an LHA archive of note.txt, and a tone as WAV and as MP3 with tags.
 */
export const FILES: Record<string, string> = {
  't.wav': wav(),
  // d/a, and d/b as a hard link to it
  'link.tgz': 'H4sIAAAAAAACA+3UOw6AIBCE4a09xd5AUIHzaLTVxMf9JZaY2Ek0/F8z209mx1peZ6IQ3JVRmslt4+1t24o6yeDY9n5VlUKNdZ+lf++7h/67tP8mGFFD/69b5qkSSLn7Hz6w/9v/964RtTmeU+H7BwAAAAAAAAAAAAAA/3cC3fBNVgAoAAA=',
  'a.png': 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAMAAAAoLQ9TAAADAFBMVEUAAIAQUIAgoIAw8ICAIICQcICgwIAAEIAQYIAgsICAMICQgICg0IAAIIDwAIAQcIAgwICAQICQkICg4IAAMIDwEIAQgIAg0IBwAICAUICQoICg8IAAQIDwIIAQkIAg4IBwEICAYICQsIAAUIDwMIAQoIAg8IBwIICAcICQwIAAYIDwQIAQsIBwMICAgICQ0IDgAIAAcIDwUIAQwIBwQICAkICQ4IDgEIAAgIDwYIAQ0IBgAIBwUICAoICQ8IDgIIAAkIDwcIAQ4IBgEIBwYICAsIDgMIAAoIDwgIAQ8IBgIIBwcICAwIDgQIAAsIDwkIBgMIBwgICA0IDQAIDgUIAAwIDwoIBgQIBwkICA4IDQEIDgYIAA0IDwsIBQAIBgUIBwoICA8IDQIIDgcIAA4IDwwIBQEIBgYIBwsIDQMIDggIAA8IDw0IBQIIBgcIBwwIDQQIDgkIDw4IBQMIBggIBw0IDAAIDQUIDgoIDw8IBQQIBgkIBw4IDAEIDQYIDgsIBAAIBQUIBgoIBw8IDAIIDQcIDgwIBAEIBQYIBgsIDAMIDQgIDg0IBAIIBQcIBgwIDAQIDQkIDg4IBAMIBQgIBg0ICwAIDAUIDQoIDg8IBAQIBQkIBg4ICwEIDAYIDQsIAwAIBAUIBQoIBg8ICwIIDAcIDQwIAwEIBAYIBQsICwMIDAgIDQ0IAwIIBAcIBQwICwQIDAkIDQ4IAwMIBAgIBQ0ICgAICwUIDAoIDQ8IAwQIBAkIBQ4ICgEICwYIDAsIAgAIAwUIBAoIBQ8ICgIICwcIDAwIAgEIAwYIBAsICgMICwgIDA0IAgIIAwcIBAwICgQICwkIDA4IAgMIAwgIBA0ICQAICgUICwoIDA8IAgQIAwkIBA4ICQEICgYICwsIAQAIAgUIAwoIBA8ICQIICgcICwwIAQEIAgYIAwsICQMICggICw0IAQIIAgcIAwwICQQICgkICw4IAQMIAggIAw0ICAAICQUICgoICw8IAQQIAgkIAw4ICAEICQYICgsID7/5ZXAAABG0lEQVQYGQEQAe/+AADgwKCAXjsY9ta2lnZTMA4AB+fHp4dmQyD93b2dfVo3FQAN7c2tjW1KJwTkxKSEYj8dABTz07OTc1AtCurKqoppRiQAHPraupp6VzQR8NCwkHBNKwAjAeHBoYFfPBn317eXd1QyACoI6MioiGdEIf7evp5+WzkAMQ/uzq6ObksoBeXFpYVjQQA4FvTUtJR0US4L68uri2pIAEAe+9u7m3tYNRLx0bGRcU8ARyUC4sKigmA9GvjYuJh4VgBOLAnpyamJaEUi/9+/n39dAFUzEO/Pr49vTCkG5samhmUAXDoX9dW1lXVSLwzszKyMbABkQh/83LycfFk2E/LSspJyAGtJJgPjw6ODYT4b+dm5mXn8tH+Bjg/6RwAAAABJRU5ErkJggg==',
  'a.gif': 'R0lGODlhEAAQAPcAAAAggBAggCAggDAggEAggFAggGAggHAggIAggJAggKAggLAggMAggNAggOAggPAggAAwgBAwgCAwgDAwgEAwgFAwgGAwgHAwgIAwgJAwgKAwgLAwgMAwgNAwgOAwgPAwgABAgBBAgCBAgDBAgEBAgFBAgGBAgHBAgIBAgJBAgKBAgLBAgMBAgNBAgOBAgPBAgABQgBBQgCBQgDBQgEBQgFBQgGBQgHBQgIBQgJBQgKBQgLBQgMBQgNBQgOBQgPBQgABggBBggCBggDBggEBggFBggGBggHBggIBggJBggKBggLBggMBggNBggOBggPBggABwgBBwgCBwgDBwgEBwgFBwgGBwgHBwgIBwgJBwgKBwgLBwgMBwgNBwgOBwgPBwgACAgBCAgCCAgDCAgECAgFCAgGCAgHCAgICAgJCAgKCAgLCAgMCAgNCAgOCAgPCAgACQgBCQgCCQgDCQgECQgFCQgGCQgHCQgICQgJCQgKCQgLCQgMCQgNCQgOCQgPCQgACggBCggCCggDCggECggFCggGCggHCggICggJCggKCggLCggMCggNCggOCggPCggACwgBCwgCCwgDCwgECwgFCwgGCwgHCwgICwgJCwgKCwgLCwgMCwgNCwgOCwgPCwgADAgBDAgCDAgDDAgEDAgFDAgGDAgHDAgIDAgJDAgKDAgLDAgMDAgNDAgODAgPDAgADQgBDQgCDQgDDQgEDQgFDQgGDQgHDQgIDQgJDQgKDQgLDQgMDQgNDQgODQgPDQgADggBDggCDggDDggEDggFDggGDggHDggIDggJDggKDggLDggMDggNDggODggPDggADwgBDwgCDwgDDwgEDwgFDwgGDwgHDwgIDwgJDwgKDwgLDwgMDwgNDwgODwgPDwgAAAgBAAgCAAgDAAgEAAgFAAgGAAgHAAgIAAgJAAgKAAgLAAgMAAgNAAgOAAgPAAgAAQgBAQgCAQgDAQgEAQgFAQgGAQgHAQgIAQgJAQgKAQgLAQgMAQgNAQgOAQgPAQgCH5BAAKAP8ALAAAAAAQABAAAAj/AMGFEzeOXDlz59ClU7eOXTt37+DFkzePXj179/Dl07ePXz9//wAEEDCAQAEDBxAkULCAQQMHDyBEkDCBQgULFzBk0LCBQwcPH0CEEDGCRAkTJ1CkULGCRQsXL2DEkDGDRg0bN3Dk0LGDRw8fP4AEETKESBEjR5AkUbKESRMnT6BEkTKFShUrV7Bk0bKFSxcvX8CEETOGTBkzZ9CkUbOGTRs3b+DEkTOHTh07d/Dk0bOHTx8/fwAFEjSIUCFDhxAlUrSIUSNHjyBFkjSJUiVLlzBl0rSJUydPn0CFEjWKVClTp1ClUrWKVStXr2DFkjWLVi1bt3Dl0rWLVy9fv4AFJBM2jFgxY8eQJVO2jFkzZ8+gRZM2jVo1a9ewZdO2jVs3b98EBAAh+QQACgD/ACwAAAAAEAAQAAAI/wDfuWvHbp26dOjOmStHbpy4cOD++evHb5++fPju2atHb568ePAeOGjAYIGCBAgOGChAYICAAAA+eOjAYYOGDBguWKhAYYKECBBeuGjBYoWKFChOmChBYoSIECB++OjBY4eOHDhu2KhBY4aMGDCeOGnCZImSJEiOGClCZIiQIEC+eOnCZYuWLFiuWKlCZYqUKFDeuGnDZo2aNGjOmClDZoyYMGD++OnDZ4+ePHju2KlDZ46cOHAeOWrEaJGiRIgOGSpEaJCgQIA+eerEaZOmTJguWapEaZKkSJBeuWrFapWqVKhOmSpFapSoUKB++erFa5euXLhu2apFa5asWLCeOSRrxmyZsmTIjhkrRmyYsGDAvnnrxm2btmzYrlmrRm2atGjQBAQAOw==',
  'a.jpg': '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4A+FH7Kn+q/4lvp/BX0z8KP2VP9X/AMS30/gr6T+FH7Kn+q/4lvp/BX0z8KP2VP8AVf8AEt9P4K9DjHxh+L95+JH0bfHr+D+97dfQ/9k=',
  'a.cab': 'TVNDRgAAAABeAAAAAAAAACwAAAAAAAAAAwEBAAEAAAAAAAAARQAAAAEAAAARAAAAAAAAAAAAIVoAACAAbm90ZS50eHQAAAAAABEAEQBmcm9tIHRoZSBhcmNoaXZlCg==',
  'a.lzh': 'HkstbGgwLREAAAARAAAAAAAhWiAACG5vdGUudHh0F81mcm9tIHRoZSBhcmNoaXZlCgA=',
  'a.mp3': 'SUQzAwAAAAAAY1RTU0UAAAA2AAAATEFNRSA2NGJpdHMgdmVyc2lvbiA0LjAgKGh0dHBzOi8vbGFtZS5zb3VyY2Vmb3JnZS5pbylUSVQyAAAACwAAAf/+VABvAG4AZQBUTEVOAAAABAAAADEwMP/zQMQAEOg+yH9DGAIpyXbbbcO7u78Rw4GBgYGD6IIAg4eD4Pg/UCBzLh/lN3L9IY4Jn8TghqAZ/JghwGf0ghy7+7p93/5cHwfB8HwQBAEAwgwAoMIKBAKBwOAAGBKDabD1/TERAAQb//NCxBcaYeKdn5toALhkxQmwYJZAqiLvC1c5hj4k6IOkFdBWfxJgvQXb8kR6j1Mv8RoRokRhRhf/Mi8SRiXS6l//l4vGJdLqSRkv//8ul0yLxeRLpdSBoS//wkDQlcHaEkAlgtEG4i4s//NAxAkVaFo8f94AADIyAgYFoExg1iNGEmIoYeIIRhMjqGZCYofjs1pk2ElmKoCmYAoARgQgeEwJYGAJROY2zXlvZv/9PuXeKx37H//7k3YpbV3poo//991dAFoEFEsGeepQuR1DA4L/80LEDhDAUmB/XRAC0wIAMwpCExCFowwJ0+SwwwMDgxWEAwYAJOBCW98ffsh/j0Vf//r/9HxVv///0a3lVopd/+vb4dmmoJ1xEx0KTjMVhwIGGTIJRKPODkmLAYgQB8kPgUwCAAvmLEP/80DEJxs6UqABm1AAg0AV/bjcTAvx3/xQLY2Go3//xaGpcWh6TD7//fcenD4hOHxCUIv/++/8qUIipAUIyBDyAE///BAHDIYNAsAQ5///wWBUKgAZzDRkfacupgSACJqEZH31WrXdWv/zQsQVE5CWgB3MEAB6t7JZWuFAS8oC4KugqBQ1KhsS4KvdKneJes7yueWCwNPxEe4NPiIsHajwixEo9LHhFiLqPcRee4iqTEFNRTQuMKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqlRBR1RvbmUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/',
}

export const REAL_USES: Record<string, readonly RealUse[]> = {
  basez: [
    { does: 'encodes and decodes in every base, and refuses bad input', stdout: 'aGk/Pn5hYg==\naGk/Pn5hYg==\naGk/Pn5hYg==\naGk_Pn5hYg==\naGk/Pn5hYg==\naGk/Pn5hYg==\nNBUT6PT6MFRA====\nNBUT6PT6MFRA====\nd1kjufjuc5h0====\n68693f3e7e6162\n68693f3e7e6162\nhi?>~ab\nhi?>~ab\nhi?>~ab\nrc=1\n',
      sh: sh`printf 'hi?>~ab' > f
/bin/basez f; /bin/base64 f; /bin/base64plain f; /bin/base64url f; /bin/base64mime f; /bin/base64pem f; /bin/base32 f; /bin/base32plain f; /bin/base32hex f; /bin/base16 f; /bin/hex f
/bin/base64url f | /bin/base64url -d; echo; /bin/base32hex f | /bin/base32hex -d; echo; /bin/hex f | /bin/unhex; echo
echo '!!' | /bin/unhex 2>/dev/null; echo rc=$?` },
  ],
  bash: [
    { does: 'runs arrays, a pipeline into a loop and a subshell', stdout: '3 Y\nn=1\nn=2\nrc=4\nsub\n',
      sh: sh`/bin/bash -c 'a=(x y z); echo ${'$'}{#a[@]} ${'$'}{a[1]^^}; printf "1\n2\n" | while read n; do echo "n=$n"; done; (exit 4); echo rc=$?; echo $(echo sub)'` },
  ],
  bc: [
    { does: 'computes with functions and big numbers', stdout: '265252859812191058636308480000000\n18446744073709551616\n.14285714285714285714\n3.14156\n7\n1267650600228229401496703205376\nFF\n',
      sh: sh`printf 'define f(n) { if (n < 2) return 1; return n * f(n-1); }\nf(30)\n2^64\nscale=20; 1/7\nscale=5; 4*a(1)\n1/0\n' | /bin/bc -lq 2>/dev/null
echo '3 4 + p 2 100 ^ p 16 o 255 p' | /bin/dc` },
  ],
  bison: [
    { does: 'writes a parser and reports a conflict', needs: ['m4'], stdout: 'rc=0\n1\n1\n1 shift/reduce conflict\nrc=1\n',
      sh: sh`printf '%%token N\n%%%%\ne: e e | N;\n' > g.y; /bin/bison -d g.y 2> err; echo rc=$?; grep -c 'yyparse (void)' g.tab.c; grep -c 'N = 258' g.tab.h; grep -o '1 shift/reduce conflict' err
printf '%%%%\ne: 3x\n' > bad.y; /bin/bison bad.y 2>/dev/null; echo rc=$?` },
  ],
  bmake: [
    { does: 'expands BSD modifiers and builds in order', stdout: 'cc a.c\ncc b.c\nlinked a.o b.o\n',
      sh: sh`printf 'SRCS=a.c b.c\nall: ${'$'}{SRCS:.c=.o}\n\t@echo linked ${'$'}{.ALLSRC};\n.for f in a b\n${'$'}{f}.o:\n\t@echo cc ${'$'}{f}.c;\n.endfor\n' > Makefile; /bin/bmake -r` },
  ],
  brotli: [
    { does: 'round-trips a file and refuses a damaged one', stdout: 'replaced\n6251e5743b6fd6a7d606130bdf7c15077ce85ebd3a0fdee284d15a46df199e38  -\nsame\nrc=1\n',
      sh: sh`seq 2000 > f; cp f g; /bin/brotli -j f; test -e f || echo replaced; /bin/brotli -dc f.br | sha256sum; /bin/brotli -d f.br; cmp f g && echo same
echo junk > x.br; /bin/brotli -t x.br 2>/dev/null; echo rc=$?` },
  ],
  byacc: [
    { does: 'writes a parser and reports a conflict', stdout: 'rc=0\nparser\n#define N 257\n1 shift/reduce conflict.\nnamed\n',
      sh: sh`printf '%%token N\n%%%%\ne: e e | N;\n' > g.y; /bin/yacc -d g.y 2>/dev/null; echo rc=$?; grep -q 'yyparse' y.tab.c && echo parser; cat y.tab.h | grep 'define N'; /bin/byacc -b h g.y 2>&1 | sed 's/.*byacc: //'; test -s h.tab.c && echo named` },
  ],
  bzip2: [
    { does: 'round-trips, recovers a block and refuses a damaged file', stdout: 'replaced\n6251e5743b6fd6a7d606130bdf7c15077ce85ebd3a0fdee284d15a46df199e38  -\nrecovered\nsame\nrc=2\n',
      sh: sh`seq 2000 > f; cp f g; /bin/bzip2 f; test -e f || echo replaced; /bin/bzcat f.bz2 | sha256sum; /bin/bzip2recover f.bz2 2>/dev/null; /bin/bzcat rec00001f.bz2 | cmp - g && echo recovered
/bin/bunzip2 f.bz2; cmp f g && echo same; echo junk > x.bz2; /bin/bzip2 -t x.bz2 2>/dev/null; echo rc=$?` },
  ],
  cabextract: [
    { does: 'lists and extracts a cabinet, and refuses another file', stdout: '        17 | 01.01.2025 00:00:00 | note.txt\nfrom the archive\nrc=1\n',
      sh: sh`/bin/cabextract -l a.cab | grep note; /bin/cabextract -q -d out a.cab; cat out/note.txt; echo junk > x.cab; /bin/cabextract -q x.cab 2>/dev/null; echo rc=$?` },
  ],
  cksfv: [
    { does: 'writes checksums, verifies them and notices a change', stdout: 'a 7A6C86F1\nb 11CA8A66\nrc=0\nrc=1\n',
      sh: sh`printf one > a; printf two > b; /bin/cksfv a b | grep -v '^;' > s; cat s; /bin/cksfv -q -f s; echo rc=$?; printf tow > b; /bin/cksfv -q -f s 2>/dev/null; echo rc=$?` },
  ],
  cmakeMinimal: [
    { does: 'configures, builds, installs and tests a project', needs: ['make'], stdout: 'rc=0\n1\nrc=0\nloud=ON\nada\n1/2 Test #1: greets ...........................   Passed\n2/2 Test #2: fails ............................***Failed\n50% tests passed, 1 tests failed out of 2\n',
      sh: sh`cat > CMakeLists.txt <<'E'
cmake_minimum_required(VERSION 3.10)
project(words NONE)
option(LOUD "in capitals" OFF)
configure_file(greet.in greet @ONLY)
add_custom_command(OUTPUT all.txt COMMAND cat ${'$'}{CMAKE_BINARY_DIR}/greet ${'$'}{CMAKE_SOURCE_DIR}/who > all.txt DEPENDS who greet)
add_custom_target(words ALL DEPENDS all.txt)
install(FILES ${'$'}{CMAKE_BINARY_DIR}/all.txt DESTINATION share)
enable_testing()
add_test(NAME greets COMMAND sh -c "grep -q ada '${'$'}{CMAKE_BINARY_DIR}/all.txt'")
add_test(NAME fails COMMAND sh -c "grep -q bob '${'$'}{CMAKE_BINARY_DIR}/all.txt'")
E
echo 'loud=@LOUD@' > greet.in; echo ada > who
/bin/cmake -S . -B out -DLOUD=ON -DCMAKE_INSTALL_PREFIX="$PWD/to" > log; echo rc=$?; grep -c 'Build files have been written' log
/bin/cmake --build out > log; echo rc=$?; /bin/cmake --install out > log; cat to/share/all.txt
(cd out; /bin/ctest 2>/dev/null | grep -E '^ *[0-9].*(assed|ailed)' | sed 's/ *[0-9.]* sec.*//')` },
    { does: 'runs a script and says what is wrong with another one', stdout: '-- a,b,c 2 0;0 A,B,C\nfacf7c7ae315fc177ccc74b3d837762f7257b6ded1e1f906b7d034f25590263d\nCMake Error at t.cmake:1 (nonsense):\n  Unknown CMake command "nonsense".\nf.txt\n',
      sh: sh`cat > s.cmake <<'E'
set(list c a b)
list(SORT list)
string(REPLACE ";" "," text "${'$'}{list}")
file(WRITE f.txt "${'$'}{text}\n")
file(SHA256 f.txt sum)
execute_process(COMMAND sh -c "cat f.txt" COMMAND sh -c "tr a-z A-Z" OUTPUT_VARIABLE up RESULTS_VARIABLE rcs)
string(JSON n GET [[{"a": [1, 2, 3]}]] a 1)
message(STATUS "${'$'}{text} ${'$'}{n} ${'$'}{rcs} ${'$'}{up}${'$'}{sum}")
E
/bin/cmake -P s.cmake; echo 'nonsense(1)' > t.cmake; /bin/cmake -P t.cmake 2>&1 | head -2; /bin/cmake -E tar czf a.tgz f.txt; /bin/cmake -E tar tf a.tgz` },
  ],
  cmark: [
    { does: 'turns Markdown into HTML and man', stdout: '<h1>Title</h1>\n<p>Some <em>text</em> &amp; a <a href="/u">link</a>.</p>\n<ol>\n<li>one</li>\n<li>two</li>\n</ol>\n.SH\nTitle\n.PP\nSome \\f[I]text\\f[] & a link (/u).\n.IP "1." 4\none\n.IP "2." 4\ntwo\n',
      sh: sh`printf '# Title\n\nSome *text* & a [link](/u).\n\n1. one\n2. two\n' > f.md; /bin/cmark f.md; /bin/cmark -t man f.md` },
  ],
  coreutils: [
    { does: 'installs with a mode, copies the time, sorts and hashes', stdout: '755\n1000\n 1 a\n 2 b\nba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  -\n   1  \\n   2  \\n\n',
      sh: sh`echo x > f; /bin/install -m 755 f g; /bin/stat -c %a g; /bin/touch -d @1000 f; /bin/cp -p f h; /bin/stat -c %Y h
printf 'b\na\nb\n' | /bin/sort | /bin/uniq -c | /bin/tr -s ' '; printf abc | /bin/sha256sum; /bin/seq 5 | /bin/head -c 4 | /bin/od -An -c` },
  ],
  dash: [
    { does: 'runs a script with a here-document and a trap', stdout: '[one]\n[a]\n2\nbye\n',
      sh: sh`printf 'trap "echo bye" EXIT\nf() { while read l; do echo "[$l]"; done; }\nf <<E\none\nE\necho a | f\n(exit 2); echo $?\n' > s; /bin/dash s` },
  ],
  diffutils: [
    { does: 'compares two and three files', stdout: '--- x\n+++ y\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\nrc=1\nrc=0\nx y differ: char 3, line 2\na\nB\nc\nd\na\ta\nb     |\tB\nc\tc\nFiles p/f and q/f differ\nOnly in q: g\n',
      sh: sh`printf 'a\nb\nc\n' > x; printf 'a\nB\nc\n' > y; printf 'a\nb\nc\nd\n' > z
/bin/diff -u --label x --label y x y; echo rc=$?; /bin/diff x x; echo rc=$?; /bin/cmp x y; /bin/diff3 -m y x z; /bin/sdiff -w 20 x y; mkdir p q; echo 1 > p/f; echo 2 > q/f; echo 3 > q/g; /bin/diff -rq p q` },
  ],
  dos2unix: [
    { does: 'converts DOS and Mac line ends both ways', stdout: 'dos2unix\nunix2dos\nmac2unix\nunix2mac\n',
      sh: sh`printf 'a\nb\n' > u; printf 'a\r\nb\r\n' > d; printf 'a\rb\r' > m
cp d f; /bin/dos2unix -q f; cmp f u && echo dos2unix; cp u f; /bin/unix2dos -q f; cmp f d && echo unix2dos; cp m f; /bin/mac2unix -q f; cmp f u && echo mac2unix; cp u f; /bin/unix2mac -q f; cmp f m && echo unix2mac` },
  ],
  duktape: [
    { does: 'runs a script and reports an exception', stdout: '{"a":[1,4,9],"m":"22"}\nTypeError\nrc=1\n',
      sh: sh`printf 'var a=[3,1,2].sort().map(function(x){return x*x});print(JSON.stringify({a:a,m:"a1b22".match(/[0-9]+$/)[0]}));try{null.x}catch(e){print(e.name)}' > f.js; /bin/duk f.js; echo 'throw 1' > g.js; /bin/duk g.js 2>/dev/null; echo rc=$?` },
  ],
  ed: [
    { does: 'edits a file and starts a command', stdout: 'w0rld\nshell-escape\nw0rld\n',
      sh: sh`printf 'a\nhello\nworld\n.\n1d\ns/o/0/\n,p\nw f\n!echo shell-escape\nq\n' | /bin/ed -s; cat f` },
    { does: 'edits in the terminal', argv: ['ed', 'n.txt'], keys: ['a\r', 'typed\r', '.\r', 'w\r', 'q\r'], shows: [/\b6\b/u], after: 'cat /mnt/n.txt', stdout: 'typed\n' },
  ],
  fd: [
    { does: 'finds by name and extension and honours .ignore', stdout: 'd/e/\nd/e/a.txt\nd/e/a.txt\nd/b.c\n',
      sh: sh`mkdir -p d/e; echo x > d/e/a.txt; echo y > d/b.c; echo '*.c' > d/.ignore; /bin/fd . d; /bin/fd -e txt . d; /bin/fd -I b d` },
  ],
  figlet: [
    { does: 'draws text in two fonts and checks a font', stdout: ' _   _ _ \n| | | (_)\n| |_| | |\n|  _  | |\n|_| |_|_|\n         \n                    _   \n                ___| |__\n               / _ \\ / /\n               \\___/_\\_\\\n                        \nrc=0\n',
      sh: sh`/bin/figlet Hi; /bin/figlet -f small -w 40 -c ok; /bin/chkfont $(/bin/figlet -I2)/small.flf > out; echo rc=$?` },
  ],
  file: [
    { does: 'recognises scripts, archives and pictures', stdout: 'POSIX shell script, ASCII text executable\ngzip compressed data\nPNG image data, 16 x 16, 8-bit colormap, non-interlaced\nGIF image data, version 89a, 16 x 16\nJPEG image data, JFIF standard 1.01, aspect ratio, density 1x1, segment length 16, baseline, precision 8, 16x16, components 3\nimage/png\n',
      sh: sh`printf '#!\057bin/sh\necho\n' > s; printf '\037\213\010\000' > z; /bin/file -b s z a.png a.gif a.jpg; /bin/file --mime-type -b a.png` },
  ],
  findutils: [
    { does: 'walks a tree, tests, runs commands and batches arguments', stdout: 'd/a.c\nd/e/b.c\nran on d/n.h\nd/n.h\na b\nc\n',
      sh: sh`mkdir -p d/e; echo x > d/a.c; echo y > d/e/b.c; echo z > d/n.h; /bin/find d -name '*.c' | sort; /bin/find d -name '*.h' -exec sh -c 'echo ran on $0' {} ';'; /bin/find d -name '*.c' -delete; /bin/find d -type f; echo a b c | /bin/xargs -n 2 sh -c 'echo $0 $1'` },
  ],
  flac: [
    { does: 'round-trips a sound, tags it and refuses a damaged file', stdout: 'TITLE=Tone\n2205\nd888582ca28d83d63b4c6433c9ee608f\nrc=0\nsame\nrc=1\n',
      sh: sh`/bin/flac -s t.wav -o t.flac; /bin/metaflac --set-tag=TITLE=Tone t.flac; /bin/metaflac --show-tag=TITLE --show-total-samples --show-md5sum t.flac; /bin/flac -s -t t.flac; echo rc=$?; /bin/flac -s -d t.flac -o u.wav; cmp t.wav u.wav && echo same; echo junk > x.flac; /bin/flac -s -t x.flac 2>/dev/null; echo rc=$?` },
  ],
  flex: [
    { does: 'writes a scanner through m4', needs: ['m4'], stdout: 'rc=0\n2\n',
      sh: sh`printf '%%%%\n[0-9]+ return 1;\n%%%%\n' > s.l; /bin/flex -o s.c s.l; echo rc=$?; grep -c '^int yylex' s.c` },
  ],
  gawk: [
    { does: 'sums fields, sorts through a command and reads one', stdout: '7=e 12=n 30=sw 79\nbaba\na\nc\ngot x y\nsystem: 3\n',
      sh: sh`printf 'n 12\ns 30\ne 7\nw 30\n' > f; /bin/gawk '{ s[$2] = s[$2] $1; t += $2 } END { n = asorti(s, k, "@ind_num_asc"); for (i = 1; i <= n; i++) printf "%s=%s ", k[i], s[k[i]]; print t; print gensub(/(a)(b)/, "\\2\\1", "g", "abab") }' f
/bin/awk 'BEGIN { print "c" | "sort"; print "a" | "sort"; close("sort"); while (("echo x y" | getline line) > 0) print "got", line; print "system:", system("exit 3") }'` },
  ],
  getopt: [
    { does: 'parses short and long options and refuses an unknown one', stdout: ' -a -b \'x\' --arg \'y z\' -- \'rest\'\n --\nrc=1\n',
      sh: sh`/bin/getopt -o ab: -l long,arg: -- -a -bx --arg 'y z' rest; /bin/getopt -o a -- -q 2>/dev/null; echo rc=$?` },
  ],
  gifsicle: [
    { does: 'describes, optimises, compares and resizes an animation', stdout: '* a.gif 2 images\n  logical screen 16x16\n  global color table [256]\n  background 0\n  + image #0 16x16\n    delay 0.10s\n  + image #1 16x16\n    delay 0.10s\nalike\n  logical screen 8x8\nrc=1\n',
      sh: sh`/bin/gifsicle -I a.gif; /bin/gifsicle -O2 a.gif -o b.gif; /bin/gifdiff a.gif b.gif && echo alike; /bin/gifsicle --resize 8x8 a.gif -o c.gif; /bin/gifsicle -I c.gif | grep 'logical screen'; /bin/gifdiff -q a.gif c.gif > out; echo rc=$?` },
  ],
  gnugrep: [
    { does: 'searches with context, patterns and exit status', stdout: '2:two\n3-three\n0\nrc=1\ne\no\nee\ntwo\ntw\nd/g\n',
      sh: sh`printf 'one\ntwo\nthree\n' > f; /bin/grep -n -A1 'tw[o]' f; /bin/grep -c zero f; echo rc=$?; /bin/grep -oE '(o|e)+$' f; cat f | /bin/grep -v e; /bin/grep -oP 't\w(?=o)' f; mkdir d; cp f d/g; /bin/grep -rl three d` },
  ],
  gnum4: [
    { does: 'expands macros, includes a file and runs commands', stdout: 'abab 42 shell\n',
      sh: sh`printf 'define([twice], [$1$1])dnl\n' > d.m4; printf 'changequote([,])include([d.m4])twice(ab) eval(6*7) esyscmd([echo shell])' | /bin/m4` },
  ],
  gnumake: [
    { does: 'builds only what is missing, expands functions and stops at a failure', stdout: 'compile\nlink\nrc=0\nlink\none\na.o b.o sub\nrc=2\n',
      sh: sh`printf 'out: part\n\t@echo link; cat part > out\npart: src\n\t@echo compile; cat src > part\n' > Makefile; echo one > src; /bin/make; /bin/make -q; echo rc=$?; rm out; /bin/make; cat out
printf 'all: bad\n\t@echo not reached;\nbad: ; @echo $(patsubst %%.c,%%.o,a.c b.c) $(shell echo sub); exit 3\n' > M; /bin/make -f M 2>/dev/null; echo rc=$?` },
    { does: 'runs jobs side by side', stdout: 'a b c d e\nrc=0\nrc=2\n',
      sh: sh`printf 'all: a b c d e\n\t@cat $^ | xargs echo\na b c d e:\n\t@echo $@ > $@\nbad: a no\nno:\n\t@exit 1\n' > Makefile; /bin/make -s -j4; echo rc=$?; /bin/make -s -j4 bad 2>/dev/null; echo rc=$?` },
    { does: 'shares its jobs with the makes it starts', needs: ['make'], stdout: 'rc=0\nsub/1 sub/2 sub/3 sub/4 sub/5 sub/6\n',
      sh: sh`mkdir sub; printf 'all: x y\nx:\n\t@$(MAKE) -C sub 1 2 3\ny:\n\t@$(MAKE) -C sub 4 5 6\n' > Makefile; printf '%%:\n\t@echo done > $@\n' > sub/Makefile; /bin/make -s -j4 2>&1; echo rc=$?; echo sub/[1-6]` },

  ],
  gnused: [
    { does: 'edits in place, with groups and addresses', stdout: '1=a\n2=b\nend\na=1\nb=2\n2!\n4!\n6!\nxYz\n',
      sh: sh`printf 'a=1\nb=2\n' > f; /bin/sed -i.bak -E 's/([a-z])=(.)/\2=\1/; $a end' f; cat f f.bak; seq 6 | /bin/sed -n '2~2{s/$/!/;p}'; echo abc | /bin/sed 'y/abc/xyz/;s/y/\U&/'` },
  ],
  gnutar: [
    { does: 'round-trips a tree with its modes', stdout: '-rwxr-xr-x\na/\na/b/\na/b/g\na/f\na/run\none\ntwo\n',
      sh: sh`mkdir -p a/b; echo one > a/f; echo two > a/b/g; cp a/f a/run; /bin/tar --mode=a+x -cf t.tar a/run; mkdir out; /bin/tar -C out -xf t.tar; /bin/tar -C out -cf again.tar a/run; /bin/tar -tvf again.tar > list; read mode rest < list; echo $mode
/bin/tar -cf t.tar a; /bin/tar -tf t.tar | sort; rm -r out; mkdir out; /bin/tar -C out -xf t.tar; cat out/a/f out/a/b/g` },
    { does: 'extracts a hard link, over an earlier extraction too', stdout: 'one\none\nrc=0\none\none\n',
      sh: sh`/bin/gzip -dc link.tgz > link.tar; /bin/tar -xf link.tar; cat d/a d/b; echo two > d/b; /bin/tar -xf link.tar; echo rc=$?; cat d/a d/b` },
  ],
  gzip: [
    { does: 'round-trips a file and refuses a damaged one', stdout: 'replaced\n6251e5743b6fd6a7d606130bdf7c15077ce85ebd3a0fdee284d15a46df199e38  -\nrc=0\nsame\nrc=1\n',
      sh: sh`seq 2000 > f; cp f g; /bin/gzip f 2>/dev/null; test -e f || echo replaced; /bin/gzip -dc f.gz | sha256sum; /bin/gzip -t f.gz; echo rc=$?; /bin/gzip -d f.gz; cmp f g && echo same; echo junk > x.gz; /bin/gzip -t x.gz 2>/dev/null; echo rc=$?` },
    { does: 'gunzip and zcat', stdout: 'squeeze\nsqueeze\ngone\n',
      sh: sh`echo squeeze > f; /bin/gzip f 2>/dev/null; /bin/zcat f.gz; /bin/gunzip f.gz; cat f; test -e f.gz || echo gone` },
  ],
  hello: [
    { does: 'greets', stdout: 'Hello, world!\ngood day\nrc=1\n', sh: sh`/bin/hello; /bin/hello -g 'good day'; /bin/hello --bad 2>/dev/null; echo rc=$?` },
  ],
  jpegoptim: [
    { does: 'makes a picture smaller and refuses another file', stdout: 'a.jpg 16x16 24bit N JFIF [OK] 701 --> 308 bytes (56.06%), optimized.\n308\nrc=1\n',
      sh: sh`/bin/jpegoptim -m40 a.jpg; cat a.jpg | wc -c; echo junk > x.jpg; /bin/jpegoptim -q x.jpg 2>/dev/null; echo rc=$?` },
  ],
  jq: [
    { does: 'filters, groups and fails on a bad value', stdout: '{"a":4,"b":2.5}\nb=2.5\n2024\nrc=5\n',
      sh: sh`echo '[{"k":"a","n":1},{"k":"b","n":2.5},{"k":"a","n":3}]' > f; /bin/jq -c 'group_by(.k)|map({(.[0].k): (map(.n)|add)})|add' f; /bin/jq -r --arg k b '.[]|select(.k==$k)|"\(.k)=\(.n)"' f; echo '"2024-01-02 x1"' | /bin/jq -r 'capture("(?<y>[0-9]+)-").y'; /bin/jq '.[0]+1' f 2>/dev/null; echo rc=$?` },
  ],
  lame: [
    { does: 'encodes a sound and decodes it again', stdout: 'rc=0\n1461\n4454\nrc=255\n',
      sh: sh`/bin/lame --quiet -b 64 t.wav t.mp3; echo rc=$?; cat t.mp3 | wc -c; /bin/lame --quiet --decode t.mp3 u.wav; cat u.wav | wc -c; /bin/lame --quiet none.wav x.mp3 2>/dev/null; echo rc=$?` },
  ],
  less: [
    { does: 'copies when its output is no terminal', stdout: 'page one\npage two\n', sh: sh`printf 'page one\npage two\n' > p; /bin/less p` },
    { does: 'pages, searches and quits in the terminal', before: 'seq 200 > /mnt/p.txt', argv: ['less', 'p.txt'], keys: [' ', '/150\r', 'q'], shows: [/\b1\s+2\s+3\b[^]*\b23\b/u, /\b40\b/u, /\b150\s+151\b/u] },
  ],
  lhasa: [
    { does: 'lists, tests and extracts an archive', stdout: '17 100.0%\n17 100.0%\nrc=0\nfrom the archive\n',
      sh: sh`/bin/lha l a.lzh | grep -o '17 100.0%'; /bin/lha tq2 a.lzh; echo rc=$?; /bin/lha xq2 a.lzh; cat note.txt` },
  ],
  libxml2: [
    { does: 'formats, queries and validates, and keeps a catalog', stdout: '<?xml version="1.0"?>\n<a>\n  <b n="1">x</b>\n  <b n="2">y</b>\n</a>\ny\n\nrc=4\nlocal.dtd\n',
      sh: sh`echo '<a><b n="1">x</b><b n="2">y</b></a>' > f.xml; /bin/xmllint --format f.xml; /bin/xmllint --xpath 'string(//b[@n=2])' f.xml; echo; echo '<a><b></a>' > bad.xml; /bin/xmllint --noout bad.xml 2>/dev/null; echo rc=$?
/bin/xmlcatalog --noout --create --add system http://x/y.dtd local.dtd c.xml; /bin/xmlcatalog c.xml http://x/y.dtd` },
  ],
  lua5_1: [
    { does: 'runs source and bytecode, and commands', stdout: '1\t4\t9\ta#b#\t2\nhi\nfalse\te\n1\t4\t9\ta#b#\t2\nhi\nfalse\te\nrc=1\n',
      sh: sh`printf 'local c=coroutine.wrap(function() for i=1,3 do coroutine.yield(i*i) end end)\nprint(c(),c(),c(),("a1b2"):gsub("%%d","#"))\nlocal f=io.popen("echo hi") io.write(f:read("*a")) f:close() print(pcall(error,"e"))' > f.lua; /bin/lua f.lua; /bin/luac -o f.luac f.lua; /bin/lua f.luac; echo 'x=(' > g.lua; /bin/luac -p g.lua 2>/dev/null; echo rc=$?` },
  ],
  lua5_2: [
    { does: 'runs source and bytecode, and commands', stdout: 'a#b#\t8\nnil\texit\t3\nhi\ntrue\texit\t0\na#b#\t8\nnil\texit\t3\nhi\ntrue\texit\t0\nrc=1\n',
      sh: sh`printf 'goto l\n::l:: print(("a1b2"):gsub("%%d","#"), bit32.band(12,10))\nprint(os.execute("exit 3"))\nlocal f=io.popen("echo hi") io.write(f:read("*a")) print(f:close())' > f.lua; /bin/lua f.lua; /bin/luac -o f.luac f.lua; /bin/lua f.luac; echo 'x=(' > g.lua; /bin/luac -p g.lua 2>/dev/null; echo rc=$?` },
  ],
  lua5_3: [
    { does: 'runs source and bytecode, and commands', stdout: '3\t8\t 0.33\tλ\t9223372036854775807\nnil\texit\t3\nhi\ntrue\texit\t0\n3\t8\t 0.33\tλ\t9223372036854775807\nnil\texit\t3\nhi\ntrue\texit\t0\nrc=1\n',
      sh: sh`printf 'print(7//2, 12&10, ("%%5.2f"):format(1/3), utf8.char(955), math.maxinteger)\nprint(os.execute("exit 3"))\nlocal f=io.popen("echo hi") io.write(f:read("a")) print(f:close())' > f.lua; /bin/lua f.lua; /bin/luac -o f.luac f.lua; /bin/lua f.luac; echo 'x=(' > g.lua; /bin/luac -p g.lua 2>/dev/null; echo rc=$?` },
  ],
  lua5_4: [
    { does: 'runs source and bytecode, and commands', stdout: '3\t8\t 0.33\tλ\t9223372036854775807\nnil\texit\t3\nhi\ntrue\texit\t0\n3\t8\t 0.33\tλ\t9223372036854775807\nnil\texit\t3\nhi\ntrue\texit\t0\nrc=1\n',
      sh: sh`printf 'local x <const> = 7//2 print(x, 12&10, ("%%5.2f"):format(1/3), utf8.char(955), math.maxinteger)\nprint(os.execute("exit 3"))\nlocal f=io.popen("echo hi") io.write(f:read("a")) print(f:close())' > f.lua; /bin/lua f.lua; /bin/luac -o f.luac f.lua; /bin/lua f.luac; echo 'x=(' > g.lua; /bin/luac -p g.lua 2>/dev/null; echo rc=$?` },
  ],
  lz4: [
    { does: 'round-trips a file and refuses a damaged one', stdout: '6251e5743b6fd6a7d606130bdf7c15077ce85ebd3a0fdee284d15a46df199e38  -\nsame\nrc=0\nrc=44\n',
      sh: sh`seq 2000 > f; /bin/lz4 -q f f.lz4; /bin/lz4 -dc f.lz4 | sha256sum; /bin/lz4 -q -d f.lz4 g; cmp f g && echo same; /bin/lz4 -q -t f.lz4; echo rc=$?; echo junk > x.lz4; /bin/lz4 -q -t x.lz4 2>/dev/null; echo rc=$?` },
  ],
  lzop: [
    { does: 'round-trips a file and refuses a damaged one', stdout: 'replaced\n6251e5743b6fd6a7d606130bdf7c15077ce85ebd3a0fdee284d15a46df199e38  -\nsame\nrc=1\n',
      sh: sh`seq 2000 > f; cp f g; /bin/lzop -U f; test -e f || echo replaced; /bin/lzop -dc f.lzo | sha256sum; /bin/lzop -d f.lzo; cmp f g && echo same; echo junk > x.lzo; /bin/lzop -qt x.lzo 2>/dev/null; echo rc=$?` },
  ],
  mawk: [
    { does: 'sums fields, splits and substitutes', stdout: '49 3 30\n2 a[b]a[b]\n003.1|ab  |A\nrc=3\n',
      sh: sh`printf 'n,12\ns,30\ne,7\n' > f; /bin/mawk -F, '{ t += $2; k[$1] = $2 } END { print t, length(k), k["s"]; x = "abab"; n = gsub(/b/, "[&]", x); print n, x; printf "%05.1f|%-4s|%c\n", 3.14159, "ab", 65 }' f; /bin/mawk 'BEGIN { exit 3 }'; echo rc=$?` },
  ],
  md4c: [
    { does: 'turns Markdown with a table into HTML', stdout: '<h1>T</h1>\n<table>\n<thead>\n<tr>\n<th>a</th>\n<th align="right">b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>1</td>\n<td align="right"><em>2</em></td>\n</tr>\n</tbody>\n</table>\n<p><del>x</del></p>\n',
      sh: sh`printf '# T\n\n| a | b |\n|---|--:|\n| 1 | *2* |\n\n~~x~~\n' > f.md; /bin/md2html --github f.md` },
  ],
  mksh: [
    { does: 'runs arrays, a pipeline into a loop and a subshell', stdout: '3 y\n[b]\nrc=4\n42\n',
      sh: sh`/bin/mksh -c 'set -A a x y z; echo ${'$'}{#a[*]} ${'$'}{a[1]}; echo b | while read l; do print -r -- "[$l]"; done; (exit 4); echo rc=$?; echo $((7 * 6))'` },
  ],
  mpg123: [
    { does: 'decodes a sound, reads its tags and writes WAV', stdout: '6956\nTitle: Tone\nTitle: Tone\n627\n6956\n',
      sh: sh`/bin/mpg123 -q -w m.wav a.mp3; cat m.wav | wc -c; /bin/mpg123-id3dump a.mp3 | grep Title; cat a.mp3 | /bin/mpg123-strip | wc -c; /bin/mpg123 -q -s a.mp3 > raw; /bin/out123 -q -m -r 22050 -w o.wav raw; cat o.wav | wc -c` },
  ],
  nano: [
    { does: 'edits and saves a file', argv: ['nano', 'note.txt'], keys: ['hello from nano', '\x0f', '\r', '\x18'], shows: [/Wrote 1 line/u], after: 'cat /mnt/note.txt', stdout: 'hello from nano\n' },
    { does: 'rnano shows a file and quits', before: 'echo only a view > /mnt/v.txt', argv: ['rnano', '-v', 'v.txt'], keys: ['\x18'], shows: [/only a view/u] },
  ],
  nasm: [
    { does: 'assembles, disassembles and refuses a bad line', stdout: '00000000  B82A000000        mov eax,0x2a\n00000005  01D8              add eax,ebx\n00000007  EBF7              jmp 0x0\nrc=0\nrc=1\n',
      sh: sh`printf 'bits 32\nstart: mov eax, 42\nadd eax, ebx\njmp start\n' > f.asm; /bin/nasm -f bin f.asm -o f.bin; /bin/ndisasm -b 32 f.bin; /bin/nasm -f elf64 -o f.o f.asm; echo rc=$?; echo 'mov eax' > g.asm; /bin/nasm -f bin g.asm 2>/dev/null; echo rc=$?` },
  ],
  ncompress: [
    { does: 'round-trips a file and refuses another one', stdout: 'replaced\n1bb2f1945177f8b8f00812ce86273ecef076499693f5e8efbf39a01f34a7750b  -\nsame\nsame\nrc=2\n',
      sh: sh`seq 2000 > f; cp f g; /bin/compress f; test -e f || echo replaced; cat f.Z | sha256sum; /bin/compress -dc f.Z | cmp - g && echo same; /bin/uncompress-ncompress -d f.Z; cmp f g && echo same; echo junk > x.Z; /bin/compress -d x.Z 2>/dev/null; echo rc=$?` },
  ],
  ninja: [
    { does: 'builds, then has nothing to do', stdout: 'hi\nninja: no work to do.\nout: c\npart: c\n',
      sh: sh`printf 'rule c\n  command = cat $in > $out\nbuild out: c part\nbuild part: c src\n' > build.ninja; echo hi > src; /bin/ninja --quiet; cat out; /bin/ninja; /bin/ninja -t targets all | sort` },
    { does: 'stops at a command that fails and leaves what needs it unbuilt', stdout: 'rc=3\nunbuilt\n',
      sh: sh`printf 'rule bad\n  command = exit 3\nrule c\n  command = cat $in > $out\nbuild part: bad\nbuild out: c part\n' > build.ninja; /bin/ninja --quiet > log; echo rc=$?; test -e out || echo unbuilt` },
  ],
  optipng: [
    { does: 'makes a picture smaller and refuses another file', stdout: '088da1b639f8c096b7910fcb4ff928db33970d97fc822bb55a7f5e6fded2f64d  -\nb.png is already optimized.\nrc=1\n',
      sh: sh`/bin/optipng -quiet a.png -out b.png; cat b.png | sha256sum; /bin/optipng -simulate b.png 2>&1 | grep 'already optimized'; echo junk > x.png; /bin/optipng -quiet x.png 2>/dev/null; echo rc=$?` },
  ],
  par: [
    { does: 'reformats a quoted paragraph', stdout: '> the quick brown\n> fox jumps over the\n> lazy dog and runs\na b c  d e f\ng h i j k l\n',
      sh: sh`printf '> the quick brown fox jumps\n> over the lazy dog and\n> runs\n' | /bin/par 20q; printf 'a b c d e f g h i j k l\n' | /bin/par 12j` },
  ],
  gnupatch: [
    { does: 'applies a diff, reverses it and refuses one that does not match', stdout: 'patching file f\na\nB\nc\nrc=1\npatching file f\na\nb\nc\n',
      sh: sh`printf 'a\nb\nc\n' > f; printf '%s\n' '--- f' '+++ f' '@@ -1,3 +1,3 @@' ' a' '-b' '+B' ' c' > p; /bin/patch < p; cat f; /bin/patch -N --dry-run < p > /dev/null; echo rc=$?; /bin/patch -R < p; cat f` },
  ],
  perl: [
    { does: 'runs a script with a hash, a file loop, POSIX and a child, and fails with the status it gives',
      stdout: 'the=3 a=2\nTHE CAT|A HAT|\nceil=4 gone=1\n[child 6\n] 0 X\nrc=3\nrc=4\nrc=2\n',
      sh: sh`cat > t.pl <<'PL'
use strict; use warnings; use POSIX qw(ceil ENOENT); use List::Util qw(sum0); use Data::Dumper ();
my %n; $n{$_}++ for split ' ', 'the cat a hat the a the';
(my $line = join ' ', map {"$_=$n{$_}"} sort grep { !/at/ } keys %n) =~ s/(\w+)=(\d) (\w+)=(\d)/$3=$4 $1=$2/;
print "$line\n";
open my $out, '>', 'in' or die; print $out "the cat\na hat\n"; close $out;
{ local $_; open my $in, '<', 'in' or die; while (<$in>) { chomp; print uc, '|' } print "\n" }
open my $gone, '<', 'absent'; printf "ceil=%d gone=%d\n", ceil(3.2), $! == ENOENT;
my $got = qx{echo child \$((2*3))}; my $status = $?; open my $p, '|-', 'tr x X; true' or die;
print "[$got] $status "; STDOUT->flush; print $p "x\n"; close $p;
system('sh', '-c', 'exit 3'); print 'rc=', $? >> 8, "\n";
exit(sum0(values %n) == 7 ? 4 : 0);
PL
/bin/perl t.pl; echo rc=$?; /bin/perl -e '$! = 2; die "no\n"' 2>/dev/null; echo rc=$?` },
    { does: 'has no sockets', stdout: 'rc=44\nSocket\n', native: "nixpkgs' perl has Socket",
      sh: sh`/bin/perl -e 'use Socket;' 2> err; echo rc=$?; grep -o 'Socket' err | head -1` },
  ],
  pkgconf: [
    { does: 'resolves a dependency and compares versions', stdout: '-la -lb\n1.2\nrc=1\n',
      sh: sh`mkdir pc; printf 'Name: a\nDescription: a\nVersion: 1.2\nRequires: b\nLibs: -la\n' > pc/a.pc; printf 'Name: b\nDescription: b\nVersion: 3\nLibs: -lb\n' > pc/b.pc; export PKG_CONFIG_PATH=$PWD/pc; /bin/pkgconf --libs a; /bin/pkgconf --modversion a; /bin/pkgconf --exists 'a > 2'; echo rc=$?` },
    { does: 'answers as pkg-config and refuses a package it has no file of', stdout: '2.5\nrc=1\nabsent\n',
      sh: sh`printf 'Name: solo\nDescription: solo\nVersion: 2.5\n' > solo.pc; export PKG_CONFIG_PATH=$PWD; /bin/pkg-config --modversion solo; /bin/pkg-config --cflags absent 2> err; echo rc=$?; grep -o absent err | head -1` },
  ],
  pngcrush: [
    { does: 'makes a picture smaller and refuses another file', stdout: '915\nrc=0\nrefused\n',
      sh: sh`/bin/pngcrush -q a.png b.png > /dev/null 2>&1; cat b.png | wc -c; /bin/pngcrush -q b.png c.png > /dev/null 2>&1; echo rc=$?; echo junk > x.png; /bin/pngcrush -q x.png y.png > /dev/null 2>&1; test -e y.png || echo refused` },
  ],
  re2c: [
    { does: 'writes a lexer in every language it has', stdout: '7a7f603ccf634d1e9a0043d475cb605c4b18976970b7bb9f2187ade78e9f8f8e  -\n4ae262398a591d7d465448ade1e70faae858a0751e62f0ed5d9229920e6c5939  -\na761229872226d478f83e2710d27ec0aeaa18ccbd4d4d2c3a8c296b985e3ac7b  -\n7ec446cc85f400cadb83806b57ed36a9f264957a43f89e86aec49d84c53b0bc2  -\n891b4c9ae14f6685072d2d8e82f2614c9ed302728a2aa780eda707381000d701  -\n8a100f251fdca2931b2c6ee6a3010e877e9e222c54634562c6ee2598174caf40  -\ne3e0a7cd06069961f1b31cac8d885a20561883a57138eac4f4d8d66354c9fe03  -\n120e3ae86736c19041052b60223c9046610096add0b64c2029c7f1153780ec8e  -\naf2dff6001930677a072bcc35127382081bd042f3534bb77f868df286a189ad7  -\ne144742b9654801176a36053828575bdec6789de5b0f9c34793110b7ccab8041  -\na41d85d917a06c87a062bd038b7c8ab241f6255d52259336669388c2c012a1df  -\n5e00667a2e3462e73d1ca752cbbec2bbff8fa9e3fe416af91b2ac829faf52e9f  -\nrc=1\n',
      sh: sh`printf '/*!re2c\n re2c:define:YYCTYPE = "unsigned char"; re2c:yyfill:enable = 0;\n [0-9]+ { return 1; }\n * { return 0; }\n*/\n' > c.re; /bin/re2c -i --no-generation-date c.re | sha256sum
printf '/*!re2c\n re2c:yyfill:enable = 0;\n [0-9]+ { 1 }\n * { 0 }\n*/\n' > x.re
for l in d go haskell java js ocaml python rust swift v zig; do /bin/re2c --lang $l -i --no-generation-date x.re 2>&1 | sha256sum; done
echo '/*!re2c [ */' > b.re; /bin/re2c b.re 2>/dev/null; echo rc=$?` },
  ],
  ripgrep: [
    { does: 'searches a tree by type', stdout: 'a/b/y.rs:1:// hello two\na/x.txt:1:hello one\na/b/y.rs\nrc=1\nhello\n',
      sh: sh`mkdir -p a/b; echo 'hello one' > a/x.txt; echo '// hello two' > a/b/y.rs; /bin/rg --sort path -n hello a; /bin/rg -t rust -l hello a; /bin/rg absent a; echo rc=$?; echo 'from hello' | /bin/rg -o 'h\w+' -` },
  ],
  scdoc: [
    { does: 'writes a manual page', stdout: '.\\" Generated by scdoc 1.11.5\n.\\" Complete documentation for this program is not available as a GNU info page\n.ie \\n(.g .ds Aq \\(aq\n.el       .ds Aq \'\n.nh\n.ad l\n.\\" Begin generated content:\n.TH "tool" "1" "1970\\-01\\-01"\n.PP\n.SH NAME\n.PP\ntool \\- does \\fBit\\fR\n.PP\n.SH OPTIONS\n.PP\n\\fB\\-x\\fR\n.RS 4\nFast.\\&\n.RE\nrc=1\n',
      sh: sh`printf 'tool(1)\n\n# NAME\n\ntool - does *it*\n\n# OPTIONS\n\n*-x*\n\tFast.\n' | SOURCE_DATE_EPOCH=0 /bin/scdoc; echo bad | /bin/scdoc > out 2>/dev/null; echo rc=$?` },
  ],
  sl: [
    { does: 'drives a train across the terminal', argv: ['sl', '-l'], keys: [], exitCode: 1, shows: [/\(O\) __ ___/u] },
  ],
  sqlite: [
    { does: 'keeps a database in a file, imports CSV and rolls back', stdout: '3|7.5|a,b,c\nok\n[{"n":"b","j":"{\\"v\\":\\"2.5\\"}"},\n{"n":"c","j":"{\\"v\\":4}"}]\nrc=1\n',
      sh: sh`printf 'n,v\na,1\nb,2.5\n' > f.csv; /bin/sqlite3 t.db '.import --csv f.csv t' 'create index i on t(n)' "insert into t values('c',4)"; /bin/sqlite3 t.db 'begin; delete from t; rollback; select count(*), sum(v), group_concat(n) from t; pragma integrity_check'; /bin/sqlite3 -json t.db "select n, json_object('v', v) j from t where n > 'a'"; /bin/sqlite3 t.db 'select * from none' 2>/dev/null; echo rc=$?` },
    { does: 'starts commands', stdout: 'from-system\n42\n', sh: sh`printf '.system echo from-system\nselect 6*7;\n' | /bin/sqlite3 :memory:` },
  ],
  tokei: [
    { does: 'counts code and comments', stdout: '"code":1\n"comments":1\n',
      sh: sh`mkdir a; printf '// note\nfn main() {}\n' > a/y.rs; /bin/tokei -o json a | grep -oE '"(code|comments)":[0-9]+' | sort -u` },
  ],
  tree: [
    { does: 'draws and selects files', stdout: 'd\n|-- b.c\n`-- e\n    `-- a.txt\n\n2 directories, 2 files\nd\nd/b.c\nd/e\n[\n    {"type":"directory","name":"d","contents":[\n        {"type":"file","name":"b.c"},\n        {"type":"directory","name":"e","contents":[\n            {"type":"file","name":"a.txt"}\n        ]}\n    ]}\n\n]\n',
      sh: sh`mkdir -p d/e; echo x > d/e/a.txt; echo y > d/b.c; /bin/tree --charset ascii d; /bin/tree --charset ascii -fi --noreport -P '*.c' d; /bin/tree -J --noreport d` },
  ],
  which: [
    { does: 'finds commands in PATH', stdout: 'rc=1\n',
      sh: sh`p=$(/bin/which which); test -n "$p" && $p nothing-like-this 2>/dev/null; echo rc=$?` },
  ],
  xxHash: [
    { does: 'hashes in every width, verifies and notices a change', stdout: '2f72073a  f\n8979e7774cef341e  f\n5fbd7071d9650c7c37732531a90ca16d  f\nXXH3_37732531a90ca16d  f\nf: OK\nrc=1\n',
      sh: sh`seq 2000 > f; /bin/xxhsum -H0 f; /bin/xxhsum -H1 f; /bin/xxhsum -H2 f; /bin/xxhsum -H3 f; /bin/xxhsum f > s 2>/dev/null; /bin/xxhsum -c s; echo x > f; /bin/xxhsum -c s > out 2>&1; echo rc=$?` },
  ],
  xxd: [
    { does: 'dumps and restores', stdout: '00000000: 4865 6c6c 6f2c 2001 2064 756d 7020 6f66  Hello, . dump of\n00000010: 2062 7974 6573                            bytes\n48656c6c6f2c20012064756d70206f66206279746573\nunsigned char f[] = {\n  0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x2c, 0x20, 0x01, 0x20, 0x64, 0x75, 0x6d,\n  0x70, 0x20, 0x6f, 0x66, 0x20, 0x62, 0x79, 0x74, 0x65, 0x73\n};\nunsigned int f_len = 22;\n00000000: 01001000 01100101 01101100 01101100  Hell\n00000004: 01101111 00101100 00100000 00000001  o, .\n00000008: 00100000 01100100 01110101 01101101   dum\n0000000c: 01110000 00100000 01101111 01100110  p of\n00000010: 00100000 01100010 01111001 01110100   byt\n00000014: 01100101 01110011                    es\nsame\n',
      sh: sh`printf 'Hello, \001 dump of bytes' > f; /bin/xxd f; /bin/xxd -p f; /bin/xxd -i f; /bin/xxd -b -c 4 f; /bin/xxd f | /bin/xxd -r | cmp - f && echo same` },
  ],
  xz: [
    { does: 'round-trips under every name and refuses a damaged file', stdout: 'replaced\n6251e5743b6fd6a7d606130bdf7c15077ce85ebd3a0fdee284d15a46df199e38  -\nxzdec\nunxz\nlzcat\nlzmadec\n\nf.lzma\nUncompressed size:             Unknown\nDictionary size:               8 MB (2^23 bytes)\nLiteral context bits (lc):     3\nLiteral pos bits (lp):         0\nNumber of pos bits (pb):       2\n\nunlzma\nrc=1\n',
      sh: sh`seq 2000 > f; cp f g; /bin/xz f; test -e f || echo replaced; /bin/xzcat f.xz | sha256sum; /bin/xzdec f.xz | cmp - g && echo xzdec; /bin/unxz f.xz; cmp f g && echo unxz
/bin/lzma f; /bin/lzcat f.lzma | cmp - g && echo lzcat; /bin/lzmadec f.lzma | cmp - g && echo lzmadec; /bin/lzmainfo f.lzma; /bin/unlzma f.lzma; cmp f g && echo unlzma; echo junk > x.xz; /bin/xz -t x.xz 2>/dev/null; echo rc=$?` },
  ],
  yasm: [
    { does: 'assembles in its three syntaxes and refuses a bad line', stdout: '2ea2b7d3586b749ee030c7206531568053603b73e528bae5e17a254763986058  -\nrc=0\nrc=1\nrc=0\nrc=0\n163\n',
      sh: sh`printf 'bits 32\nstart: mov eax, 42\nadd eax, ebx\njmp start\n' > f.asm; /bin/yasm -f bin f.asm -o f.bin; cat f.bin | sha256sum; /bin/yasm -f elf64 -o f.o f.asm; echo rc=$?; echo 'mov eax' > g.asm; /bin/yasm -f bin g.asm 2>/dev/null; echo rc=$?
printf '.386\n_TEXT segment\nmov eax, 42\n_TEXT ends\nend\n' > t.asm; /bin/ytasm -f bin -o t.bin t.asm; echo rc=$?; /bin/vsyasm -f win32 f.asm; echo rc=$?; cat f.obj | wc -c` },
  ],
  zip: [
    { does: 'makes an archive, lists it, deletes from it and splits it', stdout: 'rc=0\n@ t/\n@ t/a\n@ t/u/\n@ t/u/b\n@ t/a\n@ t/u/b\n2 zip files will be made (100% efficiency)\ncreating: z1.zip\ncreating: z2.zip\nsplit\nrc=3\n',
      sh: sh`mkdir -p t/u; seq 2000 > t/a; seq 1000 2500 > t/u/b; /bin/zip -qr z.zip t; echo rc=$?; /bin/zipnote z.zip | grep '^@ t' | sort; /bin/zip -qd z.zip t/ t/u/; /bin/zipnote z.zip | grep '^@ t' | sort; /bin/zipsplit -q -n 6000 z.zip; test -s z2.zip && echo split; echo junk > x.zip; /bin/zip -qd x.zip none 2>/dev/null >/dev/null; echo rc=$?` },
    { does: 'zipcloak encrypts and decrypts in the terminal', before: 'cd /mnt; seq 2000 > a; /bin/zip -q z.zip a; cp z.zip plain.zip', argv: ['zipcloak', 'z.zip'], keys: ['secret\r', 'secret\r'], shows: [/encrypting: a/u], after: 'cd /mnt; cmp z.zip plain.zip > /dev/null || echo encrypted', stdout: 'encrypted\n' },
  ],
  unzip: [
    { does: 'extracts, lists and tests an archive', stdout: 'one\ntwo\nNo errors detected in compressed data of z.zip.\none\none\nrc=9\n',
      sh: sh`mkdir -p t/u; echo one > t/a; echo two > t/u/b; /bin/zip -qr z.zip t; rm -r t; /bin/unzip -q z.zip; cat t/a t/u/b; /bin/unzip -tq z.zip; /bin/unzip -p z.zip t/a; /bin/zip -q o.zip t/a; cat o.zip | /bin/funzip; echo junk > x.zip; /bin/unzip -tq x.zip > out 2>&1; echo rc=$?` },
  ],
  zstd: [
    { does: 'round-trips with a dictionary-sized file and refuses a damaged one', stdout: 'f6351f5ead9a700e34275480b3856ea738122a7c57bdeb744a631251c069587a  -\nsame\nrc=0\nrc=1\n',
      sh: sh`seq 20000 > f; /bin/zstd -q -19 f -o f.zst; /bin/zstd -dc f.zst | sha256sum; /bin/zstd -q -d f.zst -o g; cmp f g && echo same; /bin/zstd -q -t f.zst; echo rc=$?; echo junk > x.zst; /bin/zstd -q -t x.zst 2>/dev/null; echo rc=$?` },
  ],
  b3sum: [
    { does: 'hashes, checks and finds a changed file', stdout: '8e4c7c1b99dbfd50e7a95185fead5ee1448fa904  f\nf: OK\nrc=0\nrc=1\n',
      sh: sh`printf 'hello\n' > f; /bin/b3sum -l 20 f; /bin/b3sum f > sums; /bin/b3sum -c sums; echo rc=$?; echo more >> f; /bin/b3sum -c sums > out 2>&1; echo rc=$?` },
  ],
  choose: [
    { does: 'picks fields by number, range and separator', stdout: 'a c\nb c d\nd\ny\n',
      sh: sh`echo 'a b c d' > f; /bin/choose 0 2 < f; /bin/choose 1:3 < f; /bin/choose -- -1 < f; echo 'x:y' | /bin/choose -f : 1` },
  ],
  cpio: [
    { does: 'packs a tree, lists it, unpacks it and refuses another file', stdout: 't\nt/a\nt/u\nt/u/b\none\ntwo\nrc=2\n',
      sh: sh`mkdir -p t/u; echo one > t/a; echo two > t/u/b; printf 't\nt/a\nt/u\nt/u/b\n' | /bin/cpio -o --quiet -H newc > a.cpio; /bin/cpio -t --quiet < a.cpio; mkdir o; cd o; /bin/cpio -id --quiet < ../a.cpio; cat t/a t/u/b; echo junk | /bin/cpio -t --quiet 2>/dev/null; echo rc=$?` },
  ],
  dateutils: [
    { does: 'adds, subtracts, converts, lists, rounds, sorts, compares and filters dates', stdout: '2024-02-29\n2024-02-29\n366\n366\n01.03.2024\n01.03.2024\n2024-02-28\n2024-02-29\n2024-03-01\n2024-02-28\n2024-02-29\n2024-03-01\n2024-03-31\n2024-03-31\n2023-01-01\n2024-05-05\n2023-01-01\n2024-05-05\n2024-05-05\n2024-05-05\nrc=0\nrc=1\n2024-03-01\n',
      sh: sh`printf '2024-05-05\n2023-01-01\n' > d; /bin/dateadd 2024-01-31 +29d; /bin/dadd 2024-01-31 +29d; /bin/datediff 2024-01-01 2025-01-01; /bin/ddiff 2024-01-01 2025-01-01; /bin/dateconv -f %d.%m.%Y 2024-03-01; /bin/dconv -f %d.%m.%Y 2024-03-01
/bin/dateseq 2024-02-28 2024-03-01; /bin/dseq 2024-02-28 2024-03-01; /bin/dateround 2024-03-01 31d; /bin/dround 2024-03-01 31d; /bin/datesort < d; /bin/dsort < d; /bin/dategrep '>2024-01-01' < d; /bin/dgrep '>2024-01-01' < d
/bin/datetest 2024-01-01 --lt 2024-02-01; echo rc=$?; /bin/dtest 2024-01-01 --gt 2024-02-01; echo rc=$?; /bin/strptime -i %d/%m/%Y -f %F 01/03/2024` },
  ],
  git: [
    { does: 'commits, branches, merges, shows a conflict and finds a line', stdout: 'M  f\n?? new\n3 files\n+two\nMerge branch \'side\'\nside\nsecond\nfirst\nrc=1\n<<<<<<< HEAD\nmain\n=======\nother\n>>>>>>> other\nf:2:two\n',
      sh: sh`/bin/git init -q -b main r; cd r; /bin/git config user.name A; /bin/git config user.email a@example.org; /bin/git config maintenance.auto false
export GIT_AUTHOR_DATE='2020-01-01T00:00:00Z' GIT_COMMITTER_DATE='2020-01-01T00:00:00Z'
echo one > f; mkdir d; echo x > d/x; echo c > c; /bin/git add .; /bin/git commit -q -m first; echo two >> f; /bin/git add f; echo n > new; /bin/git status --short; rm new
echo $(/bin/git ls-files | wc -l) files; /bin/git diff --cached | grep '^+two'; /bin/git commit -q -m second
/bin/git checkout -q -b side HEAD~1; echo y > d/y; /bin/git add .; /bin/git commit -q -m side; /bin/git checkout -q main; /bin/git merge -q --no-edit side; /bin/git log --format=%s --topo-order
/bin/git checkout -q -b other; echo other > c; /bin/git commit -q -a -m other; /bin/git checkout -q main; echo main > c; /bin/git commit -q -a -m main; /bin/git merge other > /dev/null; echo rc=$?; cat c; /bin/git grep -n two` },
    { does: 'clones, stashes, rebases and packs', needs: ['git'], stdout: 'one\nlocal\nb\na\nrc=0\n',
      sh: sh`export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.org GIT_COMMITTER_NAME=A GIT_COMMITTER_EMAIL=a@example.org
/bin/git init -q -b main r; cd r; echo one > f; /bin/git add f; /bin/git commit -q -m a; cd ..; /bin/git clone -q r s 2>/dev/null; cat s/f; cd s; echo local > f; /bin/git stash -q; echo b > g; /bin/git add g; /bin/git commit -q -m b; /bin/git stash pop -q; cat f; /bin/git checkout -q f
/bin/git rebase -q --force-rebase origin/main; /bin/git log --format=%s; /bin/git gc -q; /bin/git fsck --no-progress > /dev/null 2>&1; echo rc=$?` },
  ],
  gperf: [
    { does: 'makes a perfect hash function of keywords', stdout: '#define TOTAL_KEYWORDS 3\n#define MIN_WORD_LENGTH 2\n#define MAX_WORD_LENGTH 5\nin_word_set\nrc=1\n',
      sh: sh`printf 'if\nwhile\nelse\n' > k; /bin/gperf k > k.c; grep -E '^#define (TOTAL|M.._WORD)' k.c; grep -o '^in_word_set' k.c; printf 'if\nif\n' | /bin/gperf > /dev/null 2>&1; echo rc=$?` },
  ],
  groff: [
    { does: 'sets a manual page with a table for a terminal',
      sh: sh`printf '.TH GREET 1 2026-01-02 v1 Manual\n.SH NAME\ngreet \\- say hello\n.SH OPTIONS\n.TP\n.B \\-n\nno newline\n.TS\ntab(;);\nl r.\none;1\ntwenty;20\n.TE\n' > greet.1; /bin/groff -t -man -Tascii -P-cbu greet.1 | grep -v '^$'`,
      needs: ['tbl', 'troff', 'grotty'],
      stdout: 'GREET(1)                             Manual                             GREET(1)\nNAME\n     greet - say hello\nOPTIONS\n     -n     no newline\n            one       1\n            twenty   20\nv1                                 2026-01-02                           GREET(1)\n' },
  ],
  indent: [
    { does: 'formats C in two styles', stdout: 'int\nmain (void)\n{\n  if (1)\n    return 0;\n}\nint main(void)\n{\n    if (1)\n\treturn 0;\n}\n',
      sh: sh`echo 'int main(void){if(1)return 0;}' > a.c; /bin/indent -st a.c; /bin/indent -kr -st a.c` },
  ],
  libarchive: [
    { does: 'packs and unpacks tar and zip, and reads them all', stdout: 't/a\nt/u/b\nt/a\nt/u/b\none\ntwo\none\ntwo\none\nt/a\nt/u/b\nrc=1\n',
      sh: sh`mkdir -p t/u; echo one > t/a; echo two > t/u/b; /bin/bsdtar -czf a.tgz t; /bin/bsdtar -cf a.zip --format zip t/a t/u/b; /bin/bsdtar -tf a.tgz | grep -v '/$' | sort; /bin/bsdtar -tf a.zip; mkdir o p; /bin/bsdtar -xf a.tgz -C o; cat o/t/a o/t/u/b; /bin/bsdunzip -q a.zip -d p; cat p/t/a p/t/u/b
gzip -c t/a > a.gz; /bin/bsdcat a.gz; printf 't/a\nt/u/b\n' | /bin/bsdcpio -o --quiet > a.cpio; /bin/bsdcpio -it --quiet < a.cpio; echo junk > x; /bin/bsdtar -tf x 2>/dev/null; echo rc=$?` },
  ],
  lzip: [
    { does: 'round-trips and refuses a damaged file', stdout: 'same\nrc=0\nrc=2\n',
      sh: sh`seq 20000 > f; /bin/lzip -k -9 f; /bin/lzip -dc f.lz > g; cmp f g && echo same; /bin/lzip -t f.lz; echo rc=$?; head -c 500 f.lz > h.lz; /bin/lzip -tq h.lz; echo rc=$?` },
  ],
  oksh: [
    { does: 'runs arrays, a pipeline into a loop and a subshell', stdout: '3 y\n[b]\nrc=4\n42\n',
      sh: sh`/bin/oksh -c 'set -A a x y z; echo ${'$'}{#a[*]} ${'$'}{a[1]}; echo b | while read l; do print -r -- "[$l]"; done; (exit 4); echo rc=$?; echo $((7 * 6))'` },
  ],
  pigz: [
    { does: 'round-trips with gzip and refuses another file', stdout: 'same\nsame\nsame\nrc=1\n',
      sh: sh`seq 20000 > f; /bin/pigz -k f; gzip -dc f.gz > g; cmp f g && echo same; gzip -c f > h.gz; /bin/unpigz h.gz; cmp f h && echo same; /bin/pigz -dc f.gz | cmp - f && echo same; echo junk > x.gz; /bin/pigz -tq x.gz 2>/dev/null; echo rc=$?` },
  ],
  recode: [
    { does: 'converts character sets and line ends', stdout: 'utf-8\nlatin1\ncrlf\n&eacute;\n',
      sh: sh`printf '\351\n' > l; printf '\303\251\n' > x; printf 'a\r\n' > c; /bin/recode latin1..utf8 < l > u; cmp u x && echo utf-8; /bin/recode utf8..latin1 < u | cmp - l && echo latin1; echo a | /bin/recode utf8..utf8/CR-LF | cmp - c && echo crlf; /bin/recode utf8..html < u` },
  ],
  sd: [
    { does: 'replaces in a stream and in files', stdout: 'b-a\nx.y\n1 two\n',
      sh: sh`echo a-b | /bin/sd '(\w)-(\w)' '$2-$1'; echo 'x*y' | /bin/sd -F '*' .; echo 'one two' > f; /bin/sd one 1 f; cat f` },
  ],
  time: [
    { does: 'measures a program and passes its status on', needs: ['b3sum'], stdout: 'rc=1\nstatus 1\n',
      sh: sh`/bin/time -o t -f 'status %x' /bin/b3sum none 2>/dev/null; echo rc=$?; tail -n 1 t` },
  ],
  'universal-ctags': [
    { does: 'finds the names in C and Python and looks one up', stdout: 'C.run f.py\nadd f.c\nc f.py\nf.c function\n',
      sh: sh`printf 'int add(int a, int b) { return a + b; }\n' > f.c; printf 'class C:\n  def run(self): pass\nc = C()\n' > f.py; /bin/ctags --extras=+q -f tags f.c f.py; grep -v '^!' tags | cut -f1,2 | tr '\t' ' ' | grep -v '^C f\|^run'; /bin/readtags -t tags -F '(list $input " " $kind #t)' add | sed 's/ f$/ function/'` },
  ],
  yash: [
    { does: 'runs arrays, a pipeline into a loop and a subshell', stdout: '3 y\n[b]\nrc=4\n42\n',
      sh: sh`/bin/yash -c 'a=(x y z); echo ${'$'}{a[#]} ${'$'}{a[2]}; echo b | while read l; do echo "[$l]"; done; (exit 4); echo rc=$?; echo $((7 * 6))'` },
  ],
}

const COMMAND = /\/bin\/([\w.+-]*\w)/gu

/** The commands a use needs: those it names, and those they start. */
export function commandsOf(use: RealUse): string[] {
  const scripts = 'sh' in use ? [use.sh] : [use.before ?? '', '/bin/' + use.argv[0], use.after ?? '']
  return [...new Set([...scripts.flatMap(script => [...script.matchAll(COMMAND)].map(m => m[1]).filter((s): s is string => s !== undefined)), ...'needs' in use ? use.needs ?? [] : []])]
}
