# --- Options as Node describes them. Edge read their names out of a doc/api/cli.md in the current folder and otherwise knew 29, so that
# process.allowedNodeEnvironmentFlags was nearly empty, a Worker refused ordinary options, and `node --help` was a list of its own.
# The table is made of Node's src/node_options.{cc,h}: name, kind, whether NODE_OPTIONS and a Worker may have it, its default, its help.
import re, ast, json
NODE=os.path.join('..','node')
def options():
    have={'HAVE_OPENSSL':1,'HAVE_INSPECTOR':0,'NODE_HAVE_I18N_SUPPORT':1,'OPENSSL_VERSION_MAJOR':3}
    text=re.sub(r'/\*.*?\*/','',open(os.path.join(NODE,'src/node_options.cc')).read(),flags=re.S)
    kept,stack=[],[]
    for line in text.split('\n'):
        m=re.match(r'\s*#\s*(ifdef|ifndef|if|else|endif)\b(.*?)(//.*)?$',line)
        if not m:
            if all(stack): kept.append(re.sub(r'^\s*//.*','',line))
        elif m[1]=='else': stack[-1]=not stack[-1]
        elif m[1]=='endif': stack.pop()
        else:
            name=m[2].strip()
            if m[1]=='ifdef': yes=name in have
            elif m[1]=='ifndef': yes=name not in have
            else: yes=bool(eval(re.sub(r'\b[A-Za-z_]\w*\b',lambda w: w[0] if w[0] in ('and','or','not') else str(have.get(w[0],0)),re.sub(r'defined\((\w+)\)',lambda w: str(int(w[1] in have)),name).replace('&&',' and ').replace('||',' or ').replace('!',' not '))))
            stack.append(yes)
    text='\n'.join(kept)
    members=dict((name,kind) for kind,name in re.findall(r'^\s+(bool|int64_t|uint64_t|std::string|std::vector<std::string>|HostPort)\s+(\w+)\s*(?:=|;|\{)',open(os.path.join(NODE,'src/node_options.h')).read(),re.M))
    kinds={'bool':2,'int64_t':3,'uint64_t':4,'std::string':5,'HostPort':6,'std::vector<std::string>':7}
    strings=r'((?:"(?:[^"\\]|\\.)*"\s*)+)'
    join=lambda s: ''.join(ast.literal_eval(p) for p in re.findall(r'"(?:[^"\\]|\\.)*"',s))
    found,aliases=[],[]
    for part in re.finditer(r'^(\w+)OptionsParser::\1OptionsParser\(.*?^\}',text,re.S|re.M):
        for m in re.finditer(r'AddOption\(\s*'+strings+r',\s*'+strings+r'(.*?)\);',part[0],re.S):
            rest=m[3]; member=re.search(r'&\w+::(\w+)',rest)
            kind=1 if 'V8Option{}' in rest else 0 if 'NoOp{}' in rest else kinds[members[member[1]]] if member else 2
            found.append((join(m[1]),kind,'kAllowedInEnvvar' in rest,part[1]!='PerProcess' and kind!=1,bool(re.search(r',\s*true\b',rest)),join(m[2]) if part[1]!='Debug' else None))
        for m in re.finditer(r'AddAlias\(\s*"([^"]+)",\s*(\{.*?\}|"[^"]*")\s*\)',part[0],re.S): aliases.append((m[1],re.findall(r'"([^"]*)"',m[2])))
    assert len(found)>190 and len(aliases)>20,(len(found),len(aliases))
    return found,aliases
found,aliases=options()
c=lambda s: 'nullptr' if s is None else json.dumps(s,ensure_ascii=True).replace('??','?\\?')
same('src/edge_option_table.cc','// Made of Node\'s src/node_options.cc by packages/nodejs/patches/node-options.py\n#include "edge_option_table.h"\nnamespace edge_options {\nconst std::vector<NodeOption>& NodeOptions() {\n  static const std::vector<NodeOption> options = {\n'
  +''.join('    {%s, %d, %s, %s, %s, %s},\n'%(c(n),k,*(str(b).lower() for b in (e,w,d)),c(h)) for n,k,e,w,d,h in found)
  +'  };\n  return options;\n}\nconst std::vector<NodeOptionAlias>& NodeOptionAliases() {\n  static const std::vector<NodeOptionAlias> aliases = {\n'
  +''.join('    {%s, {%s}},\n'%(c(n),', '.join(map(c,to))) for n,to in aliases)+'''  };
  return aliases;
}

bool WorkerMayHave(std::string flag, bool in_environment, const std::string* next) {
  const bool has_value = flag.find('=') != std::string::npos;
  flag.resize(std::min(flag.size(), flag.find('=')));
  std::replace(flag.begin() + std::min<size_t>(2, flag.size()), flag.end(), '_', '-');
  for (const NodeOptionAlias& alias : NodeOptionAliases())
    if (alias.name == flag) return std::all_of(alias.to.begin(), alias.to.end(), [&](const char* to) { return to[0] != '-' || WorkerMayHave(to, in_environment, next); });
  const std::string plain = flag.starts_with("--no-") ? "--" + flag.substr(5) : "";
  for (const NodeOption& option : NodeOptions())
    if (option.name == flag || (option.type == 2 && option.name == plain)) {
      if (option.type >= 3 && !has_value && (next == nullptr || next->starts_with('-'))) return false;
      return in_environment ? option.env && (option.worker || option.type == 1) : option.worker;
    }
  return false;
}
}  // namespace edge_options
''')
same('src/edge_option_table.h','''#pragma once
#include <algorithm>
#include <string>
#include <string_view>
#include <vector>

namespace edge_options {
struct NodeOption {
  std::string_view name;
  int type;  // As internalBinding('options').types
  bool env, worker, default_is_true;
  const char* help;  // Null for the debugger's, which this build takes and does not have
};
struct NodeOptionAlias {
  std::string_view name;
  std::vector<const char*> to;
};
const std::vector<NodeOption>& NodeOptions();
const std::vector<NodeOptionAlias>& NodeOptionAliases();
// Whether a Worker takes an option, in its `execArgv` or its NODE_OPTIONS: those of the whole process it does not.
// `next` is what stands behind it, for one that needs a value.
bool WorkerMayHave(std::string flag, bool in_environment, const std::string* next);
}  // namespace edge_options
''')
sub('src/CMakeLists.txt',('  "${CMAKE_CURRENT_LIST_DIR}/edge_compile_cache.cc"\n','  "${CMAKE_CURRENT_LIST_DIR}/edge_compile_cache.cc"\n  "${CMAKE_CURRENT_LIST_DIR}/edge_option_table.cc"\n'))
P='src/edge_module_loader.cc'; s=open(P).read()
a=s.index('static std::vector<std::string> ParseAllowedFlagsFromDocs()'); b=s.index('\n}\n',a)+3; s=s[:a]+s[b:]
a=s.index('static napi_value OptionsGetCLIOptionsInfoCallback('); b=s.index('  napi_value out = CreateNullProtoObject(env);',a)
s=s[:a]+'''static napi_value OptionsGetCLIOptionsInfoCallback(napi_env env, napi_callback_info /*info*/) {
  napi_value options_map = CreateMapObject(env);
  napi_value aliases_map = CreateMapObject(env);
  if (options_map == nullptr || aliases_map == nullptr) return UndefinedValue(env);
  std::unordered_set<std::string_view> hidden;
  for (const edge_options::NodeOption& option : edge_options::NodeOptions()) {
    if (option.help == nullptr) {
      hidden.insert(option.name);
      continue;
    }
    napi_value info = nullptr;
    if (napi_create_object(env, &info) != napi_ok) return UndefinedValue(env);
    SetStringProperty(env, info, "helpText", option.help);
    SetNumberProperty(env, info, "envVarSettings", option.env ? 0 : 1);
    SetNumberProperty(env, info, "type", option.type);
    SetBoolProperty(env, info, "defaultIsTrue", option.default_is_true);
    MapSetStringKeyValue(env, options_map, std::string(option.name).c_str(), info);
  }
  for (const edge_options::NodeOptionAlias& alias : edge_options::NodeOptionAliases()) {
    if (hidden.contains(alias.to[0])) continue;
    napi_value to = nullptr;
    if (napi_create_array_with_length(env, alias.to.size(), &to) != napi_ok) return UndefinedValue(env);
    for (uint32_t i = 0; i < alias.to.size(); ++i) {
      napi_value name = nullptr;
      if (napi_create_string_utf8(env, alias.to[i], NAPI_AUTO_LENGTH, &name) == napi_ok) napi_set_element(env, to, i, name);
    }
    MapSetStringKeyValue(env, aliases_map, std::string(alias.name).c_str(), to);
  }

'''+s[b:]
open(P,'w').write(s)
sub(P,('#include "edge_option_helpers.h"\n','#include "edge_option_helpers.h"\n#include "edge_option_table.h"\n'))
P='src/internal_binding/binding_worker.cc'; s=open(P).read()
a=s.index('bool IsAllowedNodeEnvironmentFlag('); b=s.index('std::vector<std::string> ValidateExecArgv('); s=s[:a]+s[b:]
bad='''    std::string flag = %s;
    const size_t eq = flag.find('=');
    if (eq != std::string::npos) flag.resize(eq);
    if (IsDisallowedWorkerExecArgvFlag(flag) || !IsAllowedNodeEnvironmentFlag(env, flag)) {
'''
for name,all,env in (('arg','args','false'),('token','tokens','true')):
    assert s.count(bad%name)==1; s=s.replace(bad%name,'    if (!edge_options::WorkerMayHave(%s, %s, i + 1 < %s.size() ? &%s[i + 1] : nullptr)) {\n'%(name,env,all,all))
    head='  for (const std::string& %s : %s) {\n'%(name,all); i=s.index(head,s.index('ValidateExecArgv(')); s=s[:i]+'  for (size_t i = 0; i < %s.size(); ++i) {\n    const std::string& %s = %s[i];\n'%(all,name,all)+s[i+len(head):]
s=s.replace('#include "edge_option_helpers.h"\n','#include "edge_option_helpers.h"\n#include "edge_option_table.h"\n',1); assert 'edge_option_table.h' in s
open(P,'w').write(s)
P='src/edge_cli.cc'; s=open(P).read()
a=s.index('constexpr const char kNativeHelpText[] ='); b=s.index('constexpr unsigned kMaxSignal',a); s=s[:a]+s[b:]
a='    std::cout << kNativeHelpText;\n    return 0;\n'; assert s.count(a)==1
s=s.replace(a,'    return RunCliBuiltin(";", "internal/main/print_help", nullptr, error_out, RuntimeInitOptions{});\n').replace('"Usage: edge <script.js>"','"Usage: node <script.js>"')
open(P,'w').write(s)
sub('src/edge_runtime.cc',('  return ExecArgvHasFlag("--expose-gc") || ExecArgvHasFlag("--expose_gc");\n','''  // An option of the engine, so of the whole process: a Worker with options of its own has it too
  static std::atomic<bool> given{false};
  if (ExecArgvHasFlag("--expose-gc") || ExecArgvHasFlag("--expose_gc")) given = true;
  return given;
'''),('#include "edge_option_helpers.h"\n','#include "edge_option_helpers.h"\n#include <atomic>\n'))
