# What the program says of its machine (os.cpus, os.totalmem, process.memoryUsage().rss): Edge.js had fixed numbers and none
F='wasix/src/wasix_compat.cc'; s=open(F).read()
a=s.index('int getgroups('); b=s.index('extern "C" int uv_interface_addresses(')
s=s[:a]+'''static uint64_t memory_pages(int name) { return static_cast<uint64_t>(sysconf(name)) * getpagesize(); }
extern "C" uint64_t uv_get_total_memory(void) { return memory_pages(_SC_PHYS_PAGES); }
extern "C" uint64_t uv_get_constrained_memory(void) { return uv_get_total_memory(); }
extern "C" uint64_t uv_get_free_memory(void) { return memory_pages(_SC_AVPHYS_PAGES); }
extern "C" uint64_t uv_get_available_memory(void) { return uv_get_free_memory(); }

extern "C" int uv_resident_set_memory(size_t* rss) {
  *rss = __builtin_wasm_memory_size(0) * 65536;
  return 0;
}

extern "C" int uv_cpu_info(uv_cpu_info_t** cpu_infos, int* count) {
  const long online = sysconf(_SC_NPROCESSORS_ONLN);
  *count = online > 0 ? static_cast<int>(online) : 1;
  *cpu_infos = static_cast<uv_cpu_info_t*>(calloc(*count, sizeof(uv_cpu_info_t)));
  if (*cpu_infos == nullptr) return UV_ENOMEM;
  for (int i = 0; i < *count; i++) (*cpu_infos)[i].model = strdup("WebAssembly");
  return 0;
}

'''+s[b:]
s=s.replace('#include <uv.h>\n','#include <uv.h>\n#include <string.h>\n#include <unistd.h>\n',1)
open(F,'w').write(s)
