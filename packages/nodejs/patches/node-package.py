# The program as the package `node` has it: /usr/bin/node, which is npm and npx too when it is called by these names
sub('src/edge_process.cc',('''    return forced_exec;
  }
#if defined(__APPLE__)
  uint32_t size = 0;''','''    return forced_exec;
  }
#if defined(__wasm32__)
  return "/usr/bin/node";
#elif defined(__APPLE__)
  uint32_t size = 0;'''))
sub('src/edge_main.cc',('#include <iostream>\n','#include <cstdlib>\n#include <cstring>\n#include <iostream>\n#include <vector>\n'),
('''int main(int argc, char** argv) {
''','''// `npm …` is `node …/npm-cli.js …`
static std::vector<char*> AsNode(int argc, char** argv) {
  std::vector<char*> args(argv, argv + argc);
  if (argc > 0) {
    const char* slash = std::strrchr(argv[0], '/');
    const char* name = slash == nullptr ? argv[0] : slash + 1;
    const char* script = std::strcmp(name, "npm") == 0   ? "/pkg/node/lib/npm/bin/npm-cli.js"
                         : std::strcmp(name, "npx") == 0 ? "/pkg/node/lib/npm/bin/npx-cli.js"
                                                         : nullptr;
    if (script != nullptr) {
      args[0] = const_cast<char*>("node");
      args.insert(args.begin() + 1, const_cast<char*>(script));
    }
  }
  args.push_back(nullptr);
  return args;
}

int main(int argc, char** argv) {
  std::vector<char*> args = AsNode(argc, argv);
  argc = static_cast<int>(args.size()) - 1;
  argv = args.data();
  // The npm package `esbuild` starts a processor's program unless it is told of another (programs/esbuild)
  setenv("ESBUILD_BINARY_PATH", "/pkg/node/lib/programs/esbuild", 0);
'''))
# node-gyp takes the headers that are here instead of fetching some (node_version.h says that they are this version's)
sub('src/edge_module_loader.cc',('"\\"napi_build_version\\":\\"10\\"" +','"\\"napi_build_version\\":\\"10\\"," +\n                 "\\"use_prefix_to_find_headers\\":true," +\n                 "\\"node_prefix\\":\\"/pkg/node/lib\\"" +'))
# A program is searched for in the PATH that it is given, as on Linux, not in this process's: libuv has this below the WASI way
sub('deps/libuv-wasix/src/unix/process.c',("""#if defined(__wasi__)
  do
    err = posix_spawnp(pid, options->file, actions, attrs, options->args, env);
  while (err == EINTR);
  return err;
#endif

""",""))
# `node --version` says what process.version does: the source is that of the release, which this header denies ("-pre")
sub('src/node_version.h',('#define NODE_VERSION_IS_RELEASE 0','#define NODE_VERSION_IS_RELEASE 1'))
# The prompt's first line, and the help, are Node's; process.versions.edge says what this Node.js is
sub('lib/internal/main/repl.js',('Welcome to Edge.js ${process.versions.edge} (Node.js ${process.version}).','Welcome to Node.js ${process.version}.'))
sub('src/edge_cli.cc',('print Edge.js / Node.js version','print Node.js version'))
