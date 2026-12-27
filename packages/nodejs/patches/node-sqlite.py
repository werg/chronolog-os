# node:sqlite: SQLite's amalgamation, a small binding (patches/sqlite/binding_sqlite.cc) and Node's API over it
import hashlib, io, shutil, urllib.request, zipfile
D='deps/sqlite'
SQLITE=('https://www.sqlite.org/2026/sqlite-amalgamation-3540100.zip','3540100')
if not os.path.isfile(D+'/sqlite3.c'):
    os.makedirs(D,exist_ok=True)
    data=urllib.request.urlopen(SQLITE[0],timeout=60).read()
    assert hashlib.sha256(data).hexdigest()=='0a9c8e34352dad46006aa82836d5383bff9dc6bc9ce5a60553c05aa30e6ad1f9', 'not the SQLite that this is built with'
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for n in ('sqlite3.c','sqlite3.h'):
            open(D+'/'+n,'wb').write(z.read('sqlite-amalgamation-%s/%s'%(SQLITE[1],n)))
def put(source, to):
    a=open(os.path.join(HERE,'patches','sqlite',source),'rb').read()
    if not os.path.isfile(to) or open(to,'rb').read()!=a: open(to,'wb').write(a)
put('binding_sqlite.cc','src/internal_binding/binding_sqlite.cc')
os.makedirs('lib/internal/chronolog',exist_ok=True)
put('sqlite.js','lib/internal/chronolog/sqlite.js')
sub('lib/sqlite.js',("module.exports = internalBinding('sqlite');","module.exports = require('internal/chronolog/sqlite');"))
sub('src/builtin_catalog.cc',('      "sqlite",\n',''))
sub('src/binding_registry/binding_list.h',('  V(stream_pipe, internal_binding::InitStreamPipe) \\\n','  V(sqlite, internal_binding::InitSqlite)      \\\n  V(stream_pipe, internal_binding::InitStreamPipe) \\\n'))
sub('src/binding_registry/binding_registry.cc',('std::array<BindingEntry, 63>','std::array<BindingEntry, 64>'))
sub('src/internal_binding/binding_initializers.h',('napi_value InitStreamPipe(napi_env env);','napi_value InitSqlite(napi_env env);\nnapi_value InitStreamPipe(napi_env env);'))
sub('src/bindings/CMakeLists.txt',('  "${EDGE_ROOT}/src/internal_binding/binding_serdes.cc"\n','  "${EDGE_ROOT}/src/internal_binding/binding_serdes.cc"\n  "${EDGE_ROOT}/src/internal_binding/binding_sqlite.cc"\n'))
s=open('CMakeLists.txt').read()
s+='''
# node:sqlite
add_library(chronolog_sqlite STATIC "${PROJECT_ROOT}/deps/sqlite/sqlite3.c")
target_compile_definitions(chronolog_sqlite PUBLIC SQLITE_ENABLE_SESSION SQLITE_ENABLE_PREUPDATE_HOOK SQLITE_ENABLE_COLUMN_METADATA
  PRIVATE SQLITE_ENABLE_FTS3 SQLITE_ENABLE_FTS3_PARENTHESIS SQLITE_ENABLE_FTS4 SQLITE_ENABLE_FTS5 SQLITE_ENABLE_RTREE SQLITE_ENABLE_GEOPOLY
  SQLITE_ENABLE_MATH_FUNCTIONS SQLITE_ENABLE_DBSTAT_VTAB SQLITE_ENABLE_RBU SQLITE_OMIT_LOAD_EXTENSION SQLITE_THREADSAFE=1 SQLITE_DEFAULT_MEMSTATUS=0)
target_include_directories(chronolog_sqlite PUBLIC "${PROJECT_ROOT}/deps/sqlite")
target_link_libraries(edge_bindings PRIVATE chronolog_sqlite)
target_link_libraries(edge_runtime PUBLIC chronolog_sqlite)
'''
open('CMakeLists.txt','w').write(s)
# Web Storage over the same, and the version that says SQLite is there
put('webstorage.js','lib/internal/chronolog/webstorage.js')
sub('lib/internal/webstorage.js',("internalBinding('webstorage');","require('internal/chronolog/webstorage');"))
sub('src/edge_process.cc',('      {"simdutf", SIMDUTF_VERSION},\n','      {"simdutf", SIMDUTF_VERSION},\n      {"sqlite", sqlite3_libversion()},\n'),
    ('std::vector<ProcessVersionEntry> BuildProcessVersionEntries(','extern "C" const char* sqlite3_libversion(void);\n\nstd::vector<ProcessVersionEntry> BuildProcessVersionEntries('))
