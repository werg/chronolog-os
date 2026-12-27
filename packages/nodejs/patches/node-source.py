# The source of the line where an error was made, for assert.ok()'s message: read from the file that the stack names
sub('lib/internal/errors/error_source.js',('''function getErrorSourceLocation(error) {
  const pos = getErrorSourcePositions(error);''','''function positionFromStack(error) {
  // The first frame: "at name (file:line:column)"
  const { RegExpPrototypeExec, StringPrototypeSplit } = primordials;
  const found = RegExpPrototypeExec(/\\n\\s+at (?:.*? \\()?((?:file:\\/\\/)?\\/[^\\n]*?):(\\d+):(\\d+)\\)?(?:\\n|$)/, error.stack ?? '');
  if (found === null) return;
  let file = found[1];
  if (file[0] !== '/') file = require('internal/url').fileURLToPath(file);
  try {
    const sourceLine = StringPrototypeSplit(require('fs').readFileSync(file, 'utf8'), '\\n')[found[2] - 1];
    if (sourceLine !== undefined) {
      return { sourceLine, scriptResourceName: found[1], lineNumber: +found[2], startColumn: found[3] - 1 };
    }
  } catch {
    // no such file: code from eval
  }
}

function getErrorSourceLocation(error) {
  let pos = getErrorSourcePositions(error);
  if (!pos.sourceLine) pos = positionFromStack(error) ?? pos;'''))
# vm.compileFunction's `importModuleDynamically` (jest) is kept by the symbol that the compiled function has, as a vm.Script has it
sub('src/edge_module_loader.cc',('''  if (compile_status != napi_ok || out == nullptr) {
    return nullptr;
  }

  if (has_cached_data) {
    napi_value rejected = nullptr;''','''  if (compile_status != napi_ok || out == nullptr) {
    return nullptr;
  }
  napi_value compiled = nullptr;
  if (napi_get_named_property(env, out, "function", &compiled) == napi_ok && compiled != nullptr) {
    SetHostDefinedOptionSymbol(env, compiled, host_defined_option_id);
  }

  if (has_cached_data) {
    napi_value rejected = nullptr;'''))
