// programs.cjs <seed> <count> <file>: the programs of ../random-programs.cjs, each a script of its own that runs everything it made, with a zero byte after it
const [, , seed, count, file] = process.argv, fs = require('fs'), out = []
const print = 'if (only >= 0) { if (i === only) console.log(program); continue }', text = fs.readFileSync(`${__dirname}/../random-programs.cjs`, 'utf8')
if (!text.includes(print)) throw new Error('random-programs.cjs prints a program in another way')
require('vm').runInNewContext(text.replace(print, '{ console.log([strict, program]); continue }'), { process: { argv: [0, 0, seed, count, '0'] }, console: { log: one => out.push(one) } })
// What random programs seldom hit: a value that is no error, thrown where only a promise hears of it
const rare = ['Promise.resolve().then(() => { throw 1 })', 'Promise.resolve().then(() => { throw {} }).then(0, () => { try { null.x } catch { } })']
fs.writeFileSync(file, out.map(([strict, program]) => `(() => {
  const seen = [], f = [], later = [], t = of => { if (seen.length > 200) throw 1; seen.push(typeof of) }
  try { new Function('t', 'f', 'later', ${strict ? '' : "'a', 'b', 'c', 'd', "}${JSON.stringify(program)})(t, f, later, 1, 2, 'x', 4) } catch {}
  ;(async () => { for (const run of later.slice(0, 5)) await run().catch(() => 0) })()
})()\0`).concat(rare.map(one => `${one}\0`)).join(''))
