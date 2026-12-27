// What a syntax error says, as Node 24 says it: the code, and the message V8 gives. Where an import finds no such export, also the place, and what to write
// instead for a CommonJS module.
'use strict'
const assert = require('node:assert'), fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process'), vm = require('node:vm')
const cases = [
  ["let a = ;", "Unexpected token ';'"],
  ["let a; let a", "Identifier 'a' has already been declared"],
  ["var a; let a", "Identifier 'a' has already been declared"],
  ["function f(a){ let a }", "Identifier 'a' has already been declared"],
  ["let a; var a", "Identifier 'a' has already been declared"],
  ["{ let a; { var a } }", "Identifier 'a' has already been declared"],
  ["const a", "Missing initializer in const declaration"],
  ["return 1", "Illegal return statement"],
  ["(function(){ break })", "Illegal break statement"],
  ["(function(){ continue })", "Illegal continue statement: no surrounding iteration statement"],
  ["(function(){ x: { break y } })", "Undefined label 'y'"],
  ["for(;;){ continue y }", "Undefined label 'y'"],
  ["1 = 2", "Invalid left-hand side in assignment"],
  ["1++", "Invalid left-hand side expression in postfix operation"],
  ["f(a b", "missing ) after argument list"],
  ["f(a", "missing ) after argument list"],
  ["[1 2]", "Unexpected number"],
  ["({a b})", "Unexpected identifier 'b'"],
  ["({a:1", "Unexpected end of input"],
  ["if (1", "Unexpected end of input"],
  ["if (", "Unexpected end of input"],
  ["{", "Unexpected end of input"],
  ["\"abc", "Invalid or unexpected token"],
  ["\"abc\n\"", "Invalid or unexpected token"],
  ["/abc", "Invalid regular expression: missing /"],
  ["/* abc", "Invalid or unexpected token"],
  ["@a", "Invalid or unexpected token"],
  ["#a", "Private field '#a' must be declared in an enclosing class"],
  ["a.#b", "Private field '#b' must be declared in an enclosing class"],
  ["class { }", "Unexpected token '{'"],
  ["class A { a b }", "Unexpected identifier 'b'"],
  ["class A { constructor(){} constructor(){} }", "A class may only have one constructor"],
  ["class A { #a; #a }", "Identifier '#a' has already been declared"],
  ["let let = 1", "let is disallowed as a lexically bound name"],
  ["\"use strict\"; let yield", "Unexpected strict mode reserved word"],
  ["\"use strict\"; var eval", "Unexpected eval or arguments in strict mode"],
  ["\"use strict\"; with(a){}", "Strict mode code may not include a with statement"],
  ["\"use strict\"; delete a", "Delete of an unqualified identifier in strict mode."],
  ["\"use strict\"; 010", "Octal literals are not allowed in strict mode."],
  ["new.target", "new.target expression is not allowed here"],
  ["super()", "'super' keyword unexpected here"],
  ["({a(){ super() }})", "'super' keyword unexpected here"],
  ["import.meta", "Cannot use 'import.meta' outside a module"],
  ["a?.`x`", "Invalid tagged template on optional chain"],
  ["-1 ** 2", "Unary operator used immediately before exponentiation expression. Parenthesis must be used to disambiguate operator precedence"],
  ["a ?? b || c", "Unexpected token '||'"],
  ["let {a}", "Missing initializer in destructuring declaration"],
  ["let [a]", "Missing initializer in destructuring declaration"],
  ["function f(...a, b){}", "Rest parameter must be last formal parameter"],
  ["(...a, b) => 1", "Rest parameter must be last formal parameter"],
  ["function f(...a = 1){}", "Rest parameter may not have a default initializer"],
  ["for (let a = 1 of c);", "for-of loop variable declaration may not have an initializer."],
  ["for (const a;;);", "Missing initializer in const declaration"],
  ["if (1) let a", "Lexical declaration cannot appear in a single-statement context"],
  ["if (1) let [a]", "Lexical declaration cannot appear in a single-statement context"],
  ["while(0) class A {}", "Unexpected token 'class'"],
  ["if (1) const a = 1", "Unexpected token 'const'"],
  ["a: a: 1", "Label 'a' has already been declared"],
  ["throw\n1", "Illegal newline after throw"],
  ["switch(1){ default: default: }", "More than one default clause in switch statement"],
  ["switch(1){ a }", "Unexpected identifier 'a'"],
  ["try {}", "Missing catch or finally after try"],
  ["try {} catch(", "Unexpected end of input"],
  ["async () => { for await (a in b); }", "Unexpected token 'in'"],
  ["function* g(){ (a = yield) => 1 }", "Yield expression not allowed in formal parameter"],
  ["function (){}", "Function statements require a function name"],
  ["({get a(b){}})", "Getter must not have any formal parameters."],
  ["({set a(){}})", "Setter must have exactly one formal parameter."],
  ["({a, b}) = 1", "Invalid left-hand side in assignment"],
  ["({a:1} = 1)", "Invalid destructuring assignment target"],
  ["[a, ...b, c] = 1", "Rest element must be last element"],
  ["({__proto__:1, __proto__:2})", "Duplicate __proto__ fields are not allowed in object literals"],
  ["import a from \"b\"", "Cannot use import statement outside a module"],
  ["export default 1", "Unexpected token 'export'"],
  ["import(\"a\", \"b\", \"c\")", "Unexpected string"],
  ["import()", "import() requires a specifier"],
  ["3in []", "Invalid or unexpected token"],
  ["0x", "Invalid or unexpected token"],
  ["1n.5", "Unexpected number"],
  ["var 1a", "Invalid or unexpected token"],
  ["`${a", "Missing } in template expression"],
  ["`${a b}`", "Missing } in template expression"],
  ["a =>", "Unexpected end of input"],
  ["a => {} ()", "Unexpected token '('"],
  ["(a, b) => { let a }", "Identifier 'a' has already been declared"],
  ["\"\\xg\"", "Invalid hexadecimal escape sequence"],
  ["/a/gg", "Invalid regular expression flags"],
  ["/(/", "Invalid regular expression: /(/: Unterminated group"],
  ["/[b-a]/", "Invalid regular expression: /[b-a]/: Range out of order in character class"],
  ["/a**/", "Invalid regular expression: /a**/: Nothing to repeat"],
  ["/(?<a>.)(?<a>.)/", "Invalid regular expression: /(?<a>.)(?<a>.)/: Duplicate capture group name"],
  ["/\\k<b>(?<a>.)/", "Invalid regular expression: /\\k<b>(?<a>.)/: Invalid named capture referenced"],
  ["/{1}/u", "Invalid regular expression: /{1}/u: Nothing to repeat"],
  ["/a{2,1}/", "Invalid regular expression: /a{2,1}/: numbers out of order in {} quantifier"],
  ["}", "Unexpected token '}'"],
  [")", "Unexpected token ')'"],
  ["a b", "Unexpected identifier 'b'"],
  ["a 1", "Unexpected number"],
  ["a \"b\"", "Unexpected string"],
  ["a `b` c", "Unexpected identifier 'c'"],
  ["else", "Unexpected token 'else'"],
  ["catch", "Unexpected token 'catch'"],
  ["await 1", "await is only valid in async functions and the top level bodies of modules"],
  ["async function f(){ function g(){ await 1 } }", "await is only valid in async functions and the top level bodies of modules"],
  ["async function f(){ let await }", "Unexpected reserved word"],
  ["yield 1", "Unexpected number"],
  ["\"use strict\"; yield 1", "Unexpected strict mode reserved word"],
  ["\"use strict\"; implements", "Unexpected strict mode reserved word"],
  ["let a, a", "Identifier 'a' has already been declared"],
  ["class A extends B { constructor(){ super( } }", "Unexpected token '}'"],
  ["x = {a:1,,}", "Unexpected token ','"],
  ["var a = {,}", "Unexpected token ','"],
  ["new a.b c", "Unexpected identifier 'c'"],
  ["delete a.b c", "Unexpected identifier 'c'"],
  ["const {a} ", "Missing initializer in destructuring declaration"],
  ["let a\nlet a", "Identifier 'a' has already been declared"],
  ["JSON.parse(\"x\") y", "Unexpected identifier 'y'"],
]
const wrong = []
for (const [code, message] of cases) {
  let said = 'no error'
  try { new vm.Script(code) } catch (error) { said = error.message }
  if (said !== message) wrong.push({ code, message, said })
}
assert.deepStrictEqual(wrong, [])

const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exports-'))
const files = {
  'a.mjs': 'export const a = 1;\n', 'c.cjs': 'module.exports = { x: 1, ["y" + 1]: 2 };\n',
  'lines.mjs': '// one\nimport { a,\n  b } from "./a.mjs";\n', 'common.mjs': 'import { z as q } from "./c.cjs";\n', 'pass.mjs': 'export { nope } from "./a.mjs";\n',
}
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
const says = name => spawnSync(process.execPath, [path.join(dir, name)], { encoding: 'utf8' }).stderr
assert.match(says('lines.mjs'), /lines\.mjs:3\n {2}b } from "\.\/a\.mjs";\n {2}\^\n[^]*SyntaxError: The requested module '\.\/a\.mjs' does not provide an export named 'b'/)
assert.match(says('pass.mjs'), /pass\.mjs:1\n[^]*'\.\/a\.mjs' does not provide an export named 'nope'/)
assert.match(says('common.mjs'), /Named export 'z' not found\. The requested module '\.\/c\.cjs' is a CommonJS module[^]*import pkg from '\.\/c\.cjs';\nconst { z: q } = pkg;/)
// The stack of a file that does not compile begins with its line, once, also where the program prints it; an error that a module throws stays as it is
const bad = path.join(dir, 'bad.cjs'), throws = path.join(dir, 'throws.cjs')
fs.writeFileSync(bad, 'let a;\nvar foo bar;\n'); fs.writeFileSync(throws, 'throw new Error("own")\n')
const stackOf = run => { try { run() } catch (error) { return error.stack } return 'no error' }
const place = /^[^\n]*bad\.cjs:2\nvar foo bar;\n {8}\^+\n\nSyntaxError: Unexpected identifier 'bar'\n/
assert.match(stackOf(() => require(bad)), place)
assert.match(stackOf(() => vm.compileFunction('let a;\nvar foo bar;', [], { filename: 'bad.cjs' })), place)
assert.match(stackOf(() => require(throws)), /^Error: own\n/)
assert.strictEqual(says('bad.cjs').split('var foo bar;').length, 2)
fs.rmSync(dir, { recursive: true })
console.log(`${cases.length} syntax errors ok`)
