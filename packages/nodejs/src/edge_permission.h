#pragma once
// Node's permission model (`--permission`, `--allow-…`): what this process may read and write, and whether it may start
// programs, workers, WASI and addons. The rules are the process's: a worker has those of the program that started it.
#include <string>
#include <string_view>
#include <vector>

#include "node_api.h"

namespace edge_permission {

enum class Scope { kNone, kFileSystem, kFileSystemRead, kFileSystemWrite, kChildProcess, kWorkerThreads, kWASI, kInspector, kAddon };

// The rules as the options give them; `entry` is the program's file, which may always be read. Once, before any script.
void Configure(const std::vector<std::string>& options, const std::string& entry);
bool Enabled();
bool Granted(Scope scope, std::string_view resource = {});
// `process.permission.has(scope, resource)`
bool Has(std::string_view scope, std::string_view resource, bool with_resource);
// Lays the checks around the functions of a binding, before anything has seen them
void Guard(napi_env env, std::string_view binding, napi_value object);

}  // namespace edge_permission
