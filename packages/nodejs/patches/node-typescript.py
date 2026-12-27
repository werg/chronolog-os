# TypeScript files (`node file.ts`): Node's lib/internal/modules/typescript.js strips their types with amaro, which is WebAssembly
import json
NODE=os.path.join('..','node')
same('deps/amaro/dist/index.js',open(os.path.join(NODE,'deps/amaro/dist/index.js')).read())
sub('src/edge_process.cc',('      {"ada", ADA_VERSION},\n','      {"ada", ADA_VERSION},\n      {"amaro", "%s"},\n'%json.load(open(os.path.join(NODE,'deps/amaro/package.json')))['version']),
    ('"node_use_amaro", 0)','"node_use_amaro", 1)'),
    ('  if (napi_set_named_property(env, variables_obj, "node_use_amaro", zero) != napi_ok) {','  napi_value one = nullptr;\n  if (napi_create_int32(env, 1, &one) != napi_ok || napi_set_named_property(env, variables_obj, "node_use_amaro", one) != napi_ok) {'))
sub('src/edge_module_loader.cc',('      "--network-family-autoselection",\n      "--warnings",\n  };\n  const std::vector<std::pair','      "--network-family-autoselection",\n      "--strip-types",\n      "--warnings",\n  };\n  const std::vector<std::pair'),('"node_use_amaro", false','"node_use_amaro", true'),('\\"node_use_amaro\\":false','\\"node_use_amaro\\":true'))
