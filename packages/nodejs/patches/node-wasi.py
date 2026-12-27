# node:wasi: Node's uvwasi and what its src/node_wasi.cc does with it, reached from scripts and modules by patches/wasi/binding_wasi.cc
import re
NODE=os.path.join('..','node')
for d in ('src','include'):
    for n in os.listdir(os.path.join(NODE,'deps/uvwasi',d)): same('deps/uvwasi/%s/%s'%(d,n),open(os.path.join(NODE,'deps/uvwasi',d,n)).read())
s=open(os.path.join(NODE,'src/node_wasi.cc')).read()
a=s.index('uint32_t WASI::ArgsGet('); b=s.index('void WASI::_SetMemory(')
same('src/internal_binding/node_wasi_calls.inc',re.sub(r'(?m)^(uint32_t|void) WASI::(\w+)\(',r'static \1 \2(',s[a:b]))
same('src/internal_binding/node_wasi_names.inc',''.join(re.findall(r'(?m)^  V\(\w+, "\w+"\)\n',s)))
same('src/internal_binding/binding_wasi.cc',open(os.path.join(HERE,'patches/wasi/binding_wasi.cc')).read())
sub('src/builtin_catalog.cc',('      "wasi",\n',''))
sub('src/binding_registry/binding_list.h',('  V(wasm_web_api, internal_binding::InitWasmWebApi) \\\n','  V(wasi, internal_binding::InitWasi)          \\\n  V(wasm_web_api, internal_binding::InitWasmWebApi) \\\n'))
sub('src/binding_registry/binding_registry.cc',('std::array<BindingEntry, 64>','std::array<BindingEntry, 65>'))
sub('src/internal_binding/binding_initializers.h',('napi_value InitStreamPipe(napi_env env);','napi_value InitWasi(napi_env env);\nnapi_value InitStreamPipe(napi_env env);'))
sub('src/bindings/CMakeLists.txt',('  "${EDGE_ROOT}/src/internal_binding/binding_serdes.cc"\n','  "${EDGE_ROOT}/src/internal_binding/binding_serdes.cc"\n  "${EDGE_ROOT}/src/internal_binding/binding_wasi.cc"\n'))
s=open('CMakeLists.txt').read()
s+='''
# node:wasi
file(GLOB _uvwasi "${PROJECT_ROOT}/deps/uvwasi/src/*.c")
add_library(chronolog_uvwasi STATIC ${_uvwasi})
target_include_directories(chronolog_uvwasi PUBLIC "${PROJECT_ROOT}/deps/uvwasi/include")
target_compile_definitions(chronolog_uvwasi PRIVATE _GNU_SOURCE)
target_link_libraries(chronolog_uvwasi PUBLIC uv_a)
target_link_libraries(edge_bindings PRIVATE chronolog_uvwasi)
target_link_libraries(edge_runtime PUBLIC chronolog_uvwasi)
'''
open('CMakeLists.txt','w').write(s)
