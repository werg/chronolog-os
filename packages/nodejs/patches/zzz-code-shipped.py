# npm comes compiled: /pkg/node/lib/npm/.compiled has an entry of the compile cache for each of its modules, whether or not that cache is on.
# u32 how many, then for each its name in the cache (u64), where it is and its size (u32 each), and the entries as the cache's own files have them
C='src/edge_compile_cache.cc'
sub(C,('#include <system_error>\n','#include <system_error>\n#include <unordered_map>\n#include <utility>\n'),
('thread_local State t_state;\n','''thread_local State t_state;

constexpr std::string_view kShipped = "/pkg/node/lib/npm/";

// The entry of the pack with this name, or nothing
bool ReadShipped(uint64_t name, std::vector<uint8_t>* out) {
  struct Pack {
    int fd = -1;
    std::unordered_map<uint64_t, std::pair<uint32_t, uint32_t>> at;
  };
  static const Pack* const pack = [] {
    Pack* made = new Pack();
    const int fd = ::open((std::string(kShipped) + ".compiled").c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0) return made;
    const auto read = [fd](std::vector<uint8_t>* bytes, size_t from) {
      size_t have = 0;
      while (have < bytes->size()) {
        const ssize_t got = ::pread(fd, bytes->data() + have, bytes->size() - have, static_cast<off_t>(from + have));
        if (got <= 0) return false;
        have += static_cast<size_t>(got);
      }
      return true;
    };
    struct stat st {};
    std::vector<uint8_t> count(4), index;
    if (::fstat(fd, &st) == 0 && read(&count, 0) && ReadU32(count.data(), 0) <= static_cast<uint64_t>(st.st_size) / 16) {
      index.resize(size_t{16} * ReadU32(count.data(), 0));
      if (read(&index, 4)) {
        for (size_t i = 0; i < index.size(); i += 16) {
          const uint32_t from = ReadU32(index.data(), i + 8), size = ReadU32(index.data(), i + 12);
          if (size >= kHeaderSize && uint64_t{from} + size <= static_cast<uint64_t>(st.st_size)) made->at[ReadU64(index.data(), i)] = {from, size};
        }
      }
    }
    if (made->at.empty()) ::close(fd); else made->fd = fd;
    return made;
  }();
  const auto found = pack->at.find(name);
  if (found == pack->at.end()) return false;
  out->resize(found->second.second);
  size_t have = 0;
  while (have < out->size()) {
    const ssize_t got = ::pread(pack->fd, out->data() + have, out->size() - have, static_cast<off_t>(found->second.first + have));
    if (got <= 0) { out->clear(); return false; }
    have += static_cast<size_t>(got);
  }
  return true;
}
'''),
('bool Enabled() {\n','''bool Handles(std::string_view filename) {
  if (t_state.enabled) return true;
  if (filename.rfind("file://", 0) == 0) filename.remove_prefix(7);
  return filename.rfind(kShipped, 0) == 0;
}

bool Enabled() {
'''),
('  if (!t_state.enabled || filename.empty()) return false;\n','  if (filename.empty() || !Handles(filename)) return false;\n'),
('''  if (key_path.empty()) return false;
  if (t_state.portable) {''','''  if (key_path.empty()) return false;
  const bool shipped = key_path.rfind(kShipped, 0) == 0;
  if (t_state.portable && !shipped) {'''),
('''  entry_path_ = t_state.tagged_directory + '/' + Hex(XXH3_64bits(key_material.data(), key_material.size()), 16);
  active_ = true;

  Debug("[compile cache] reading cache from %s for %s %s...", entry_path_.c_str(), type_name(), source_name_.c_str());
  std::string error;
  if (!ReadEntryFile(entry_path_, &file_, &error)) {
''','''  const uint64_t name = XXH3_64bits(key_material.data(), key_material.size());
  const bool found = shipped && ReadShipped(name, &file_);
  if (!t_state.enabled && !found) return false;
  entry_path_ = t_state.enabled ? t_state.tagged_directory + '/' + Hex(name, 16) : std::string();
  active_ = true;

  Debug("[compile cache] reading cache from %s for %s %s...", entry_path_.c_str(), type_name(), source_name_.c_str());
  std::string error;
  if (!found && !ReadEntryFile(entry_path_, &file_, &error)) {
'''),
('  if (!active_ || payload == nullptr || size == 0 || size > UINT32_MAX) return;\n','  if (!active_ || entry_path_.empty() || payload == nullptr || size == 0 || size > UINT32_MAX) return;\n'))
sub('src/edge_compile_cache.h',('bool Enabled();\n','''bool Enabled();

// Whether an entry may be there for this file: the cache is on, or it is one of npm's, which come compiled
bool Handles(std::string_view filename);
'''))
sub('src/edge_module_loader.cc',('  if (edge_compile_cache::Enabled()) {\n    use_bytecode = compile_cache.Open(env,','  if (edge_compile_cache::Handles(ValueToUtf8(env, filename))) {\n    use_bytecode = compile_cache.Open(env,'))
sub('src/internal_binding/binding_module_wrap.cc',('      } else if ((edge_compile_cache::Enabled() || edge_bytecode_cache::Enabled()) &&','      } else if ((edge_compile_cache::Handles(argc >= 1 && argv[0] != nullptr ? ValueToUtf8(env, argv[0]) : "") || edge_bytecode_cache::Enabled()) &&'),
('          if (edge_compile_cache::Enabled()) {\n            use_bytecode','          if (edge_compile_cache::Handles(url_utf8)) {\n            use_bytecode'))
