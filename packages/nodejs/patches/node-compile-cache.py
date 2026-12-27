# A program that `npm i -g` installed keeps its modules' compiled forms (Node's compile cache) in its own package: its first run writes them, and later
# ones start in a fraction of the time. An update of the package takes them away, and who can change them can change the program as well.
# NODE_COMPILE_CACHE names another folder as ever, and NODE_DISABLE_COMPILE_CACHE leaves it out
sub('lib/internal/modules/run_main.js',('const {\n  StringPrototypeEndsWith,\n','const {\n  RegExpPrototypeExec,\n  StringPrototypeEndsWith,\n'),
('''    resolvedMain = resolveMainPath(main);
''','''    resolvedMain = resolveMainPath(main);
    const installed = resolvedMain && RegExpPrototypeExec(/^.*?\\/lib\\/node_modules\\/(?:@[^/]+\\/)?[^/@.][^/]*(?=\\/)/, resolvedMain);
    if (installed) require('internal/modules/helpers').enableCompileCache(`${installed[0]}/node_modules/.cache/node-compile-cache`);
'''))
