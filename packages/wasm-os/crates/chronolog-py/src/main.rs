//! `py.wasm` (`/pkg/python3` / `/pkg/py`): Chronolog-native Wasm Python 3 runtime powered by
//! RustPython + `chronolog_proc`.
//!
//! Usage:
//!   python3 -c "print(sum(range(101)))"
//!   python3 /mnt/script.py
//!   echo "print(2 ** 10)" | python3
//!
//! Provides built-in `chronolog_read_file(path)`, `chronolog_write_file(path, text)`,
//! `chronolog_sql(query, params_json?)`, `chronolog_exec(query, params_json?)`,
//! `chronolog_query(topic, query_json?)`, and `chronolog_sha256(text)` plus `import chronolog`.

use chronolog_proc_sdk as sdk;
use rustpython_vm as vm;
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{self, Read, Write};

fn resolve_path(p: &str) -> String {
    if p.starts_with('/') {
        return p.to_string();
    }
    let cwd = env::var("PWD").unwrap_or_else(|_| "/mnt".to_string());
    if cwd == "/" { format!("/{p}") } else { format!("{cwd}/{p}") }
}

#[vm::pymodule]
mod chronolog {
    use super::*;
    use vm::VirtualMachine;

    #[pyfunction]
    fn read_file(path: String, vm: &VirtualMachine) -> vm::PyResult<String> {
        let abs = resolve_path(&path);
        fs::read_to_string(&abs).map_err(|e| vm.new_os_error(format!("read_file({abs}): {e}")))
    }

    #[pyfunction]
    fn write_file(path: String, text: String, vm: &VirtualMachine) -> vm::PyResult<()> {
        let abs = resolve_path(&path);
        fs::write(&abs, text.as_bytes()).map_err(|e| vm.new_os_error(format!("write_file({abs}): {e}")))
    }

    #[pyfunction]
    fn sql(query: String, params_json: vm::function::OptionalArg<String>, vm: &VirtualMachine) -> vm::PyResult<String> {
        let params: Vec<Value> = params_json
            .into_option()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let res = sdk::query_sql("db", &query, &params).map_err(|e| vm.new_runtime_error(e))?;
        Ok(serde_json::to_string(&res).unwrap_or_default())
    }

    #[pyfunction]
    fn execute(query: String, params_json: vm::function::OptionalArg<String>, vm: &VirtualMachine) -> vm::PyResult<bool> {
        let params: Vec<Value> = params_json
            .into_option()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        sdk::exec_sql("db", &json!({ "statements": [{ "sql": query, "params": params }] }))
            .map_err(|e| vm.new_runtime_error(e))?;
        Ok(true)
    }

    #[pyfunction]
    fn query(topic: String, query_json: vm::function::OptionalArg<String>, vm: &VirtualMachine) -> vm::PyResult<String> {
        let q: Value = query_json
            .into_option()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null);
        let res = sdk::query_topic(&topic, &q).map_err(|e| vm.new_runtime_error(e))?;
        Ok(serde_json::to_string(&res).unwrap_or_default())
    }

    #[pyfunction]
    fn sha256(text: String) -> String {
        sdk::sha256_hex(text.as_bytes())
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let interactive = args.get(1).is_some_and(|arg| arg == "-i");
    let (code, source_name) = if interactive {
        (String::new(), "<stdin>".to_string())
    } else if args.len() >= 3 && args[1] == "-c" {
        (args[2].clone(), "<string>".to_string())
    } else if args.len() >= 2 && !args[1].starts_with('-') {
        let abs = resolve_path(&args[1]);
        match fs::read_to_string(&abs) {
            Ok(s) => (s, args[1].clone()),
            Err(e) => {
                eprintln!("python3: {}: {e}", args[1]);
                std::process::exit(1);
            }
        }
    } else {
        let mut buf = String::new();
        let _ = io::stdin().read_to_string(&mut buf);
        (buf, "<stdin>".to_string())
    };

    let mut settings = vm::Settings::default();
    settings.argv = args.clone();
    if let Ok(pypath) = env::var("PYTHONPATH") {
        for p in pypath.split(':').filter(|s| !s.is_empty()) {
            settings.path_list.push(p.to_string());
        }
    }
    let cwd = env::var("PWD").unwrap_or_else(|_| "/mnt".to_string());
    settings.path_list.push(cwd);
    let builder = vm::Interpreter::builder(settings);
    let def = chronolog::module_def(&builder.ctx);
    let interp = builder.add_native_module(def).build();

    let exit_code = interp.enter(|vm| {
        let bootstrap = r#"
import sys, chronolog
import _frozen_importlib as _fi

class _ChronologFsLoader:
    def __init__(self, path, is_pkg):
        self._path = path
        self._is_pkg = is_pkg
    def create_module(self, spec):
        return None
    def exec_module(self, module):
        src = chronolog.read_file(self._path)
        module.__file__ = self._path
        if self._is_pkg:
            module.__path__ = [self._path.rsplit('/', 1)[0]]
        exec(compile(src, self._path, 'exec'), module.__dict__)

class _ChronologFsFinder:
    def find_spec(self, fullname, path=None, target=None):
        parts = fullname.split('.')
        leaf = parts[-1]
        search = list(path) if path is not None else list(sys.path)
        for base in search:
            if not base:
                continue
            b = base.rstrip('/')
            pkg_init = f"{b}/{leaf}/__init__.py"
            try:
                chronolog.read_file(pkg_init)
                spec = _fi.ModuleSpec(fullname, _ChronologFsLoader(pkg_init, True), origin=pkg_init, is_package=True)
                spec.submodule_search_locations = [f"{b}/{leaf}"]
                return spec
            except OSError:
                pass
            mod_file = f"{b}/{leaf}.py"
            try:
                chronolog.read_file(mod_file)
                return _fi.ModuleSpec(fullname, _ChronologFsLoader(mod_file, False), origin=mod_file, is_package=False)
            except OSError:
                pass
        return None

sys.meta_path.append(_ChronologFsFinder())
"#;
        let _ = vm.run_string(vm.new_scope_with_builtins(), bootstrap, "<chronolog-bootstrap>".to_string());
        let scope = vm.new_scope_with_builtins();
        let rc = if interactive {
            repl(vm, scope)
        } else {
            match vm.run_string(scope, &code, source_name) {
                Ok(_) => 0,
                Err(exc) => {
                    vm.print_exception(exc);
                    1
                }
            }
        };
        flush_output(vm);
        rc
    });
    if exit_code != 0 {
        std::process::exit(exit_code);
    }
}

fn repl(vm: &vm::VirtualMachine, scope: vm::scope::Scope) -> i32 {
    loop {
        print!(">>> ");
        if io::stdout().flush().is_err() {
            return 1;
        }
        let mut bytes = Vec::new();
        loop {
            let mut byte = [0];
            match io::stdin().read(&mut byte) {
                Ok(0) if bytes.is_empty() => return 0,
                Ok(0) => break,
                Ok(_) if byte[0] == b'\n' => break,
                Ok(_) => bytes.push(byte[0]),
                Err(err) if matches!(err.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {}
                Err(err) => {
                    eprintln!("python3: {err}");
                    return 1;
                }
            }
        }
        let Ok(line) = String::from_utf8(bytes) else {
            eprintln!("python3: expected UTF-8 input");
            continue;
        };
        let line = line + "\n";
        match line.trim() {
            ".exit" | "quit()" => return 0,
            "" => continue,
            _ => {}
        }
        match vm.compile(&line, vm::compiler::Mode::Single, "<stdin>".into()) {
            Ok(code) => {
                if let Err(exc) = vm.run_code_obj(code, scope.clone()) {
                    vm.print_exception(exc);
                }
            }
            Err(err) => vm.print_exception(vm.new_syntax_error(&err, Some(&line))),
        }
        flush_output(vm);
    }
}

fn flush_output(vm: &vm::VirtualMachine) {
    let _ = vm.run_string(
        vm.new_scope_with_builtins(),
        "import sys; sys.stdout.flush(); sys.stderr.flush()",
        "<flush>".into(),
    );
}
