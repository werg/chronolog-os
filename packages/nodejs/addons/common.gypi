# What node-gyp takes from the Node that an addon is for (addon.gypi beside it has the rest): the settings of the OS's cc, which makes
# a library for dlopen of -shared. Addons ask for __linux__ where process.platform says linux.
{
  'variables': {
    'configuring_node%': 0, 'visibility%': 'hidden', 'library%': 'static_library', 'component%': 'static_library', 'standalone_static_library%': 1,
    'node_engine%': 'quickjs', 'node_use_openssl%': 'true', 'node_shared%': 'false', 'openssl_fips%': '', 'openssl_no_asm%': 1, 'clang%': 1, 'llvm_version%': '23.1',
    'host_arch%': 'wasm32', 'target_arch%': 'wasm32', 'napi_build_version%': '10', 'enable_lto%': 'false', 'is_debug%': 0, 'v8_enable_i18n_support%': 1, 'uv_library%': 'static_library',
  },
  'target_defaults': {
    'default_configuration': 'Release',
    'configurations': {
      'Debug': { 'defines': [ 'DEBUG', '_DEBUG' ], 'cflags': [ '-g', '-O0' ] },
      'Release': { 'cflags': [ '-O2' ] },
    },
    'defines': [ '__linux__=1', '_FILE_OFFSET_BITS=64', '_GNU_SOURCE' ],
    'cflags': [ '-fPIC', '-Wno-unused-parameter' ],
    'cflags_cc': [ '-std=gnu++20', '-fno-rtti', '-fno-exceptions' ],
    'ldflags': [],
    'target_conditions': [ [ '_type=="loadable_module"', { 'ldflags': [ '-shared' ] } ] ],
  },
}
