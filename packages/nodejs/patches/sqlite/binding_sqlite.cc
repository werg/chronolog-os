// internalBinding('sqlite'): the little of SQLite that lib/internal/chronolog/sqlite.js builds Node's node:sqlite from.
// Arguments are checked there; here are the calls into SQLite and the passage of values.
#include <sqlite3.h>

#include <cstdint>
#include <cstring>
#include <set>
#include <string>
#include <vector>

#include "internal_binding/binding_initializers.h"

namespace internal_binding {
namespace {

constexpr int64_t kSafe = (int64_t{1} << 53) - 1;

struct Stmt;
struct Session;
struct Db {
  napi_env env = nullptr;
  sqlite3* db = nullptr;
  std::set<Stmt*> statements;
  std::set<Session*> sessions;
  napi_ref authorizer = nullptr;
};
struct Stmt {
  Db* db = nullptr;
  sqlite3_stmt* stmt = nullptr;
};
struct Session {
  Db* db = nullptr;
  sqlite3_session* session = nullptr;
};
struct Backup {
  sqlite3_backup* backup = nullptr;
  sqlite3* to = nullptr;
};
struct Function {
  napi_env env;
  napi_ref call = nullptr, start = nullptr, step = nullptr, result = nullptr, inverse = nullptr;
  bool bigints = false;
};

#define ARGS(n)                       \
  size_t argc = n;                    \
  napi_value argv[n] = {nullptr};     \
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr)

napi_value Undefined(napi_env env) { napi_value v; napi_get_undefined(env, &v); return v; }
napi_value Null(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value Int(napi_env env, int64_t n) { napi_value v; napi_create_int64(env, n, &v); return v; }
napi_value Big(napi_env env, int64_t n) { napi_value v; napi_create_bigint_int64(env, n, &v); return v; }
napi_value Bool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
napi_value Text(napi_env env, const char* s, size_t n = NAPI_AUTO_LENGTH) {
  napi_value v;
  if (s == nullptr) return Null(env);
  napi_create_string_utf8(env, s, n, &v);
  return v;
}
std::string Str(napi_env env, napi_value v) {
  size_t n = 0;
  if (napi_get_value_string_utf8(env, v, nullptr, 0, &n) != napi_ok) return {};
  std::string s(n + 1, '\0');
  napi_get_value_string_utf8(env, v, s.data(), s.size(), &n);
  s.resize(n);
  return s;
}
int32_t I32(napi_env env, napi_value v) { int32_t n = 0; napi_get_value_int32(env, v, &n); return n; }
bool Truth(napi_env env, napi_value v) { bool b = false; napi_get_value_bool(env, v, &b); return b; }
napi_valuetype Type(napi_env env, napi_value v) { napi_valuetype t = napi_undefined; napi_typeof(env, v, &t); return t; }
bool Pending(napi_env env) { bool p = false; napi_is_exception_pending(env, &p); return p; }
void Set(napi_env env, napi_value o, const char* k, napi_value v) { napi_set_named_property(env, o, k, v); }

napi_value Bytes(napi_env env, const void* data, size_t size) {
  void* to = nullptr;
  napi_value buffer, view;
  napi_create_arraybuffer(env, size, &to, &buffer);
  if (size > 0) std::memcpy(to, data, size);
  napi_create_typedarray(env, napi_uint8_array, size, buffer, 0, &view);
  return view;
}
bool ViewBytes(napi_env env, napi_value v, const uint8_t** data, size_t* size) {
  bool is = false;
  void* at = nullptr;
  napi_value buffer;
  size_t offset = 0, length = 0;
  if (napi_is_typedarray(env, v, &is) == napi_ok && is) {
    napi_typedarray_type type;
    napi_get_typedarray_info(env, v, &type, &length, &at, &buffer, &offset);
    static const size_t width[] = {1, 1, 1, 2, 2, 4, 4, 4, 8, 8, 8};
    length *= type < sizeof width / sizeof *width ? width[type] : 1;
  } else if (napi_is_dataview(env, v, &is) == napi_ok && is) {
    napi_get_dataview_info(env, v, &length, &at, &buffer, &offset);
  } else {
    return false;
  }
  *data = static_cast<const uint8_t*>(at);
  *size = length;
  return true;
}

// An Error with code ERR_SQLITE_ERROR, and SQLite's own code and words beside its message
napi_value MakeError(napi_env env, int code, const char* message) {
  napi_value error;
  napi_create_error(env, Text(env, "ERR_SQLITE_ERROR"), Text(env, message != nullptr ? message : sqlite3_errstr(code)), &error);
  Set(env, error, "errcode", Int(env, code));
  Set(env, error, "errstr", Text(env, sqlite3_errstr(code)));
  return error;
}
napi_value Fail(napi_env env, sqlite3* db, int code) {
  if (Pending(env)) return nullptr;  // a JavaScript function of the statement threw: that is the error
  int extended = db != nullptr ? sqlite3_extended_errcode(db) : code;
  if (db != nullptr && (extended & 0xff) != (code & 0xff)) extended = code;
  napi_throw(env, MakeError(env, extended, db != nullptr && sqlite3_errcode(db) != SQLITE_OK ? sqlite3_errmsg(db) : sqlite3_errstr(code)));
  return nullptr;
}
napi_value Coded(napi_env env, const char* code, const char* message) {
  napi_throw_error(env, code, message);
  return nullptr;
}

template <typename T>
T* Unwrap(napi_env env, napi_value v) {
  void* p = nullptr;
  napi_get_value_external(env, v, &p);
  return static_cast<T*>(p);
}
template <typename T>
napi_value Wrap(napi_env env, T* p, napi_finalize finalize) {
  napi_value v;
  napi_create_external(env, p, finalize, nullptr, &v);
  return v;
}

void CloseStmt(Stmt* s) {
  if (s->stmt != nullptr) sqlite3_finalize(s->stmt);
  s->stmt = nullptr;
  if (s->db != nullptr) s->db->statements.erase(s);
  s->db = nullptr;
}
void CloseSession(Session* s) {
  if (s->session != nullptr) sqlite3session_delete(s->session);
  s->session = nullptr;
  if (s->db != nullptr) s->db->sessions.erase(s);
  s->db = nullptr;
}
int CloseDb(Db* d) {
  while (!d->statements.empty()) CloseStmt(*d->statements.begin());
  while (!d->sessions.empty()) CloseSession(*d->sessions.begin());
  int rc = d->db != nullptr ? sqlite3_close_v2(d->db) : SQLITE_OK;
  d->db = nullptr;
  return rc;
}

napi_value Open(napi_env env, napi_callback_info info) {
  ARGS(3);
  auto* d = new Db{env};
  const std::string path = Str(env, argv[0]);
  int rc = sqlite3_open_v2(path.c_str(), &d->db, I32(env, argv[1]) | SQLITE_OPEN_URI, nullptr);
  if (rc != SQLITE_OK) {
    Fail(env, d->db, rc);
    sqlite3_close_v2(d->db);
    delete d;
    return nullptr;
  }
  sqlite3_extended_result_codes(d->db, 0);
  sqlite3_busy_timeout(d->db, I32(env, argv[2]));
  return Wrap(env, d, [](napi_env, void* p, void*) { auto* d = static_cast<Db*>(p); CloseDb(d); delete d; });
}
napi_value Close(napi_env env, napi_callback_info info) {
  ARGS(1);
  Db* d = Unwrap<Db>(env, argv[0]);
  int rc = CloseDb(d);
  if (rc != SQLITE_OK) return Fail(env, nullptr, rc);
  return Undefined(env);
}
napi_value Exec(napi_env env, napi_callback_info info) {
  ARGS(2);
  Db* d = Unwrap<Db>(env, argv[0]);
  const std::string sql = Str(env, argv[1]);
  int rc = sqlite3_exec(d->db, sql.c_str(), nullptr, nullptr, nullptr);
  if (rc != SQLITE_OK) return Fail(env, d->db, rc);
  return Undefined(env);
}
napi_value Prepare(napi_env env, napi_callback_info info) {
  ARGS(2);
  Db* d = Unwrap<Db>(env, argv[0]);
  const std::string sql = Str(env, argv[1]);
  auto* s = new Stmt{d};
  int rc = sqlite3_prepare_v2(d->db, sql.c_str(), static_cast<int>(sql.size()), &s->stmt, nullptr);
  if (rc != SQLITE_OK) {
    delete s;
    return Fail(env, d->db, rc);
  }
  d->statements.insert(s);
  return Wrap(env, s, [](napi_env, void* p, void*) { auto* s = static_cast<Stmt*>(p); CloseStmt(s); delete s; });
}
napi_value Finalize(napi_env env, napi_callback_info info) { ARGS(1); CloseStmt(Unwrap<Stmt>(env, argv[0])); return Undefined(env); }
napi_value Alive(napi_env env, napi_callback_info info) { ARGS(1); return Bool(env, Unwrap<Stmt>(env, argv[0])->stmt != nullptr); }
napi_value Reset(napi_env env, napi_callback_info info) {
  ARGS(2);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  sqlite3_reset(s->stmt);
  if (Truth(env, argv[1])) sqlite3_clear_bindings(s->stmt);
  return Undefined(env);
}
napi_value ParamNames(napi_env env, napi_callback_info info) {
  ARGS(1);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  const int n = sqlite3_bind_parameter_count(s->stmt);
  napi_value out;
  napi_create_array_with_length(env, n, &out);
  for (int i = 0; i < n; i++) napi_set_element(env, out, i, Text(env, sqlite3_bind_parameter_name(s->stmt, i + 1)));
  return out;
}
// bind(stmt, index from 1, null | number | bigint | string | ArrayBufferView); false if a bigint does not fit
napi_value Bind(napi_env env, napi_callback_info info) {
  ARGS(3);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  const int i = I32(env, argv[1]);
  int rc = SQLITE_OK;
  const uint8_t* data = nullptr;
  size_t size = 0;
  switch (Type(env, argv[2])) {
    case napi_null: rc = sqlite3_bind_null(s->stmt, i); break;
    case napi_number: {
      double n = 0;
      napi_get_value_double(env, argv[2], &n);
      rc = sqlite3_bind_double(s->stmt, i, n);
      break;
    }
    case napi_bigint: {
      int64_t n = 0;
      bool lossless = false;
      napi_get_value_bigint_int64(env, argv[2], &n, &lossless);
      if (!lossless) return Bool(env, false);
      rc = sqlite3_bind_int64(s->stmt, i, n);
      break;
    }
    case napi_string: {
      const std::string text = Str(env, argv[2]);
      rc = sqlite3_bind_text(s->stmt, i, text.data(), static_cast<int>(text.size()), SQLITE_TRANSIENT);
      break;
    }
    default:
      if (!ViewBytes(env, argv[2], &data, &size)) return Coded(env, "ERR_INVALID_ARG_TYPE", "Provided value cannot be bound to SQLite parameter.");
      rc = sqlite3_bind_blob64(s->stmt, i, size > 0 ? data : reinterpret_cast<const uint8_t*>(""), size, SQLITE_TRANSIENT);
  }
  if (rc != SQLITE_OK) return Fail(env, s->db->db, rc);
  return Bool(env, true);
}
napi_value Step(napi_env env, napi_callback_info info) {
  ARGS(1);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  const int rc = sqlite3_step(s->stmt);
  if (Pending(env)) { sqlite3_reset(s->stmt); return nullptr; }
  if (rc == SQLITE_ROW) return Bool(env, true);
  if (rc == SQLITE_DONE) return Bool(env, false);
  sqlite3* db = s->db->db;
  Fail(env, db, rc);
  sqlite3_reset(s->stmt);
  return nullptr;
}

bool OutOfRange(napi_env env, int64_t n) {
  if (n <= kSafe && n >= -kSafe) return false;
  const std::string message = "Value is too large to be represented as a JavaScript number: " + std::to_string(n);
  napi_throw_range_error(env, "ERR_OUT_OF_RANGE", message.c_str());
  return true;
}
napi_value Column(napi_env env, sqlite3_stmt* stmt, int i, bool bigints) {
  switch (sqlite3_column_type(stmt, i)) {
    case SQLITE_INTEGER: {
      const int64_t n = sqlite3_column_int64(stmt, i);
      if (bigints) return Big(env, n);
      return OutOfRange(env, n) ? nullptr : Int(env, n);
    }
    case SQLITE_FLOAT: { napi_value v; napi_create_double(env, sqlite3_column_double(stmt, i), &v); return v; }
    case SQLITE_TEXT: return Text(env, reinterpret_cast<const char*>(sqlite3_column_text(stmt, i)), sqlite3_column_bytes(stmt, i));
    case SQLITE_BLOB: return Bytes(env, sqlite3_column_blob(stmt, i), sqlite3_column_bytes(stmt, i));
    default: return Null(env);
  }
}
napi_value Row(napi_env env, napi_callback_info info) {
  ARGS(2);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  const bool bigints = Truth(env, argv[1]);
  const int n = sqlite3_column_count(s->stmt);
  napi_value out;
  napi_create_array_with_length(env, n, &out);
  for (int i = 0; i < n; i++) {
    napi_value v = Column(env, s->stmt, i, bigints);
    if (v == nullptr) return nullptr;
    napi_set_element(env, out, i, v);
  }
  return out;
}
napi_value ColumnNames(napi_env env, napi_callback_info info) {
  ARGS(1);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  const int n = sqlite3_column_count(s->stmt);
  napi_value out;
  napi_create_array_with_length(env, n, &out);
  for (int i = 0; i < n; i++) napi_set_element(env, out, i, Text(env, sqlite3_column_name(s->stmt, i)));
  return out;
}
napi_value Columns(napi_env env, napi_callback_info info) {
  ARGS(1);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  const int n = sqlite3_column_count(s->stmt);
  napi_value out;
  napi_create_array_with_length(env, n, &out);
  for (int i = 0; i < n; i++) {
    napi_value o;
    napi_create_object(env, &o);
    Set(env, o, "column", Text(env, sqlite3_column_origin_name(s->stmt, i)));
    Set(env, o, "database", Text(env, sqlite3_column_database_name(s->stmt, i)));
    Set(env, o, "name", Text(env, sqlite3_column_name(s->stmt, i)));
    Set(env, o, "table", Text(env, sqlite3_column_table_name(s->stmt, i)));
    Set(env, o, "type", Text(env, sqlite3_column_decltype(s->stmt, i)));
    napi_set_element(env, out, i, o);
  }
  return out;
}
napi_value Sql(napi_env env, napi_callback_info info) { ARGS(1); return Text(env, sqlite3_sql(Unwrap<Stmt>(env, argv[0])->stmt)); }
napi_value ExpandedSql(napi_env env, napi_callback_info info) {
  ARGS(1);
  Stmt* s = Unwrap<Stmt>(env, argv[0]);
  char* text = sqlite3_expanded_sql(s->stmt);
  if (text == nullptr) return Fail(env, nullptr, SQLITE_NOMEM);
  napi_value out = Text(env, text);
  sqlite3_free(text);
  return out;
}
napi_value Changes(napi_env env, napi_callback_info info) {
  ARGS(2);
  Db* d = Unwrap<Stmt>(env, argv[0])->db;
  const int64_t changes = sqlite3_changes64(d->db), id = sqlite3_last_insert_rowid(d->db);
  const bool bigints = Truth(env, argv[1]);
  napi_value out;
  napi_create_object(env, &out);
  Set(env, out, "changes", bigints ? Big(env, changes) : Int(env, changes));
  Set(env, out, "lastInsertRowid", bigints ? Big(env, id) : Int(env, id));
  return out;
}
napi_value InTransaction(napi_env env, napi_callback_info info) { ARGS(1); return Bool(env, sqlite3_get_autocommit(Unwrap<Db>(env, argv[0])->db) == 0); }
napi_value Filename(napi_env env, napi_callback_info info) {
  ARGS(2);
  const std::string name = Str(env, argv[1]);
  const char* file = sqlite3_db_filename(Unwrap<Db>(env, argv[0])->db, name.c_str());
  return file != nullptr && file[0] != '\0' ? Text(env, file) : Null(env);
}
napi_value DbConfig(napi_env env, napi_callback_info info) {
  ARGS(3);
  Db* d = Unwrap<Db>(env, argv[0]);
  int rc = sqlite3_db_config(d->db, I32(env, argv[1]), I32(env, argv[2]), nullptr);
  if (rc != SQLITE_OK) return Fail(env, d->db, rc);
  return Undefined(env);
}
// limit(db, id, value or -1) -> the value before
napi_value Limit(napi_env env, napi_callback_info info) {
  ARGS(3);
  return Int(env, sqlite3_limit(Unwrap<Db>(env, argv[0])->db, I32(env, argv[1]), I32(env, argv[2])));
}

// --- functions and aggregates written in JavaScript
void FreeFunction(void* p) {
  auto* f = static_cast<Function*>(p);
  for (napi_ref r : {f->call, f->start, f->step, f->result, f->inverse})
    if (r != nullptr) napi_delete_reference(f->env, r);
  delete f;
}
napi_ref Keep(napi_env env, napi_value v) {
  napi_ref r = nullptr;
  if (v != nullptr && Type(env, v) != napi_undefined) {
    // a value that is not an object cannot be referred to everywhere: it is kept in one
    napi_value box;
    napi_create_object(env, &box);
    Set(env, box, "v", v);
    napi_create_reference(env, box, 1, &r);
  }
  return r;
}
napi_value Kept(napi_env env, napi_ref r) {
  napi_value box = nullptr, v = nullptr;
  if (r == nullptr) return Undefined(env);
  napi_get_reference_value(env, r, &box);
  napi_get_named_property(env, box, "v", &v);
  return v;
}
bool Argument(napi_env env, sqlite3_value* value, bool bigints, napi_value* out) {
  switch (sqlite3_value_type(value)) {
    case SQLITE_INTEGER: {
      const int64_t n = sqlite3_value_int64(value);
      if (bigints) *out = Big(env, n);
      else if (OutOfRange(env, n)) return false;
      else *out = Int(env, n);
      return true;
    }
    case SQLITE_FLOAT: napi_create_double(env, sqlite3_value_double(value), out); return true;
    case SQLITE_TEXT: *out = Text(env, reinterpret_cast<const char*>(sqlite3_value_text(value)), sqlite3_value_bytes(value)); return true;
    case SQLITE_BLOB: *out = Bytes(env, sqlite3_value_blob(value), sqlite3_value_bytes(value)); return true;
    default: *out = Null(env); return true;
  }
}
void Result(napi_env env, sqlite3_context* ctx, napi_value v) {
  const uint8_t* data = nullptr;
  size_t size = 0;
  bool is_promise = false;
  switch (Type(env, v)) {
    case napi_undefined:
    case napi_null: sqlite3_result_null(ctx); return;
    case napi_number: { double n = 0; napi_get_value_double(env, v, &n); sqlite3_result_double(ctx, n); return; }
    case napi_bigint: {
      int64_t n = 0;
      bool lossless = false;
      napi_get_value_bigint_int64(env, v, &n, &lossless);
      if (!lossless) {
        napi_throw_range_error(env, "ERR_OUT_OF_RANGE", "BigInt value is too large for SQLite");
        sqlite3_result_error(ctx, "", 0);
        return;
      }
      sqlite3_result_int64(ctx, n);
      return;
    }
    case napi_string: { const std::string s = Str(env, v); sqlite3_result_text(ctx, s.data(), static_cast<int>(s.size()), SQLITE_TRANSIENT); return; }
    default:
      if (ViewBytes(env, v, &data, &size)) {
        sqlite3_result_blob64(ctx, size > 0 ? data : reinterpret_cast<const uint8_t*>(""), size, SQLITE_TRANSIENT);
        return;
      }
      napi_is_promise(env, v, &is_promise);
      sqlite3_result_error(ctx, is_promise ? "Asynchronous user-defined functions are not supported"
                                           : "Returned JavaScript value cannot be converted to a SQLite value", -1);
  }
}
bool Call(napi_env env, napi_value fn, std::vector<napi_value>& args, napi_value* out) {
  return napi_call_function(env, Undefined(env), fn, args.size(), args.data(), out) == napi_ok;
}
void Scalar(sqlite3_context* ctx, int argc, sqlite3_value** argv) {
  auto* f = static_cast<Function*>(sqlite3_user_data(ctx));
  napi_env env = f->env;
  napi_handle_scope scope;
  napi_open_handle_scope(env, &scope);
  std::vector<napi_value> args(argc);
  napi_value out = nullptr;
  bool ok = !Pending(env);
  for (int i = 0; ok && i < argc; i++) ok = Argument(env, argv[i], f->bigints, &args[i]);
  if (ok && Call(env, Kept(env, f->call), args, &out)) Result(env, ctx, out);
  else sqlite3_result_error(ctx, "", 0);
  napi_close_handle_scope(env, scope);
}
struct State { napi_ref value; bool made; bool failed; bool valued; };
State* StateOf(sqlite3_context* ctx, Function* f) {
  auto* s = static_cast<State*>(sqlite3_aggregate_context(ctx, sizeof(State)));
  if (s == nullptr || s->made) return s;
  napi_env env = f->env;
  napi_value start = Kept(env, f->start);
  if (Type(env, start) == napi_function) {
    std::vector<napi_value> none;
    if (!Call(env, start, none, &start)) { s->failed = true; start = Undefined(env); }
  }
  s->value = Keep(env, start);
  s->made = true;
  return s;
}
void Advance(sqlite3_context* ctx, int argc, sqlite3_value** argv, bool inverse) {
  auto* f = static_cast<Function*>(sqlite3_user_data(ctx));
  napi_env env = f->env;
  napi_handle_scope scope;
  napi_open_handle_scope(env, &scope);
  State* s = StateOf(ctx, f);
  std::vector<napi_value> args(argc + 1);
  napi_value out = nullptr;
  bool ok = s != nullptr && !s->failed && !Pending(env);
  if (ok) args[0] = Kept(env, s->value);
  for (int i = 0; ok && i < argc; i++) ok = Argument(env, argv[i], f->bigints, &args[i + 1]);
  if (ok && Call(env, Kept(env, inverse ? f->inverse : f->step), args, &out)) {
    if (s->value != nullptr) napi_delete_reference(env, s->value);
    s->value = Keep(env, out);
  } else {
    if (s != nullptr) s->failed = true;
    sqlite3_result_error(ctx, "", 0);
  }
  napi_close_handle_scope(env, scope);
}
void Finish(sqlite3_context* ctx, bool last) {
  auto* f = static_cast<Function*>(sqlite3_user_data(ctx));
  napi_env env = f->env;
  napi_handle_scope scope;
  napi_open_handle_scope(env, &scope);
  State* s = StateOf(ctx, f);
  if (s == nullptr || s->failed || Pending(env)) {
    sqlite3_result_error(ctx, "", 0);
  } else if (last && s->valued) {
    // over a window every row had its value: what ends it is not read
  } else {
    s->valued = !last;
    napi_value value = Kept(env, s->value), fn = Kept(env, f->result), out = value;
    std::vector<napi_value> args{value};
    if (Type(env, fn) == napi_function && !Call(env, fn, args, &out)) sqlite3_result_error(ctx, "", 0);
    else Result(env, ctx, out);
  }
  if (last && s != nullptr && s->value != nullptr) {
    napi_delete_reference(env, s->value);
    s->value = nullptr;
  }
  napi_close_handle_scope(env, scope);
}
// createFunction(db, name, argc, flags, bigints, fn)
napi_value CreateFunction(napi_env env, napi_callback_info info) {
  ARGS(6);
  Db* d = Unwrap<Db>(env, argv[0]);
  const std::string name = Str(env, argv[1]);
  auto* f = new Function{env};
  f->bigints = Truth(env, argv[4]);
  f->call = Keep(env, argv[5]);
  int rc = sqlite3_create_function_v2(d->db, name.c_str(), I32(env, argv[2]), SQLITE_UTF8 | I32(env, argv[3]), f, Scalar, nullptr, nullptr, FreeFunction);
  if (rc != SQLITE_OK) return Fail(env, d->db, rc);
  return Undefined(env);
}
// createAggregate(db, name, argc, flags, bigints, start, step, result?, inverse?)
napi_value CreateAggregate(napi_env env, napi_callback_info info) {
  ARGS(9);
  Db* d = Unwrap<Db>(env, argv[0]);
  const std::string name = Str(env, argv[1]);
  auto* f = new Function{env};
  f->bigints = Truth(env, argv[4]);
  f->start = Keep(env, argv[5]);
  f->step = Keep(env, argv[6]);
  f->result = Keep(env, argv[7]);
  f->inverse = Keep(env, argv[8]);
  int rc = sqlite3_create_window_function(
      d->db, name.c_str(), I32(env, argv[2]), SQLITE_UTF8 | I32(env, argv[3]), f,
      [](sqlite3_context* ctx, int argc, sqlite3_value** argv) { Advance(ctx, argc, argv, false); },
      [](sqlite3_context* ctx) { Finish(ctx, true); },
      f->inverse != nullptr ? +[](sqlite3_context* ctx) { Finish(ctx, false); } : nullptr,
      f->inverse != nullptr ? +[](sqlite3_context* ctx, int argc, sqlite3_value** argv) { Advance(ctx, argc, argv, true); } : nullptr,
      FreeFunction);
  if (rc != SQLITE_OK) return Fail(env, d->db, rc);
  return Undefined(env);
}

int Authorize(void* p, int action, const char* a, const char* b, const char* c, const char* e) {
  auto* d = static_cast<Db*>(p);
  napi_env env = d->env;
  if (Pending(env)) return SQLITE_DENY;
  napi_handle_scope scope;
  napi_open_handle_scope(env, &scope);
  std::vector<napi_value> args{Int(env, action), Text(env, a), Text(env, b), Text(env, c), Text(env, e)};
  napi_value out = nullptr;
  int rc = SQLITE_DENY;
  if (Call(env, Kept(env, d->authorizer), args, &out)) {
    if (Type(env, out) != napi_number) napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Authorizer callback must return an integer authorization code");
    else {
      rc = I32(env, out);
      if (rc != SQLITE_OK && rc != SQLITE_DENY && rc != SQLITE_IGNORE) {
        napi_throw_range_error(env, "ERR_OUT_OF_RANGE", "Authorizer callback returned a invalid authorization code");
        rc = SQLITE_DENY;
      }
    }
  }
  napi_close_handle_scope(env, scope);
  return rc;
}
napi_value SetAuthorizer(napi_env env, napi_callback_info info) {
  ARGS(2);
  Db* d = Unwrap<Db>(env, argv[0]);
  if (d->authorizer != nullptr) napi_delete_reference(env, d->authorizer);
  d->authorizer = Type(env, argv[1]) == napi_function ? Keep(env, argv[1]) : nullptr;
  int rc = sqlite3_set_authorizer(d->db, d->authorizer != nullptr ? Authorize : nullptr, d);
  if (rc != SQLITE_OK) return Fail(env, d->db, rc);
  return Undefined(env);
}

// --- sessions and changesets
napi_value CreateSession(napi_env env, napi_callback_info info) {
  ARGS(3);
  Db* d = Unwrap<Db>(env, argv[0]);
  const std::string name = Str(env, argv[1]);
  auto* s = new Session{d};
  int rc = sqlite3session_create(d->db, name.c_str(), &s->session);
  if (rc == SQLITE_OK) {
    const std::string table = Type(env, argv[2]) == napi_string ? Str(env, argv[2]) : std::string();
    rc = sqlite3session_attach(s->session, table.empty() ? nullptr : table.c_str());
  }
  if (rc != SQLITE_OK) { delete s; return Fail(env, d->db, rc); }
  d->sessions.insert(s);
  return Wrap(env, s, [](napi_env, void* p, void*) { auto* s = static_cast<Session*>(p); CloseSession(s); delete s; });
}
napi_value Changeset(napi_env env, napi_callback_info info) {
  ARGS(2);
  Session* s = Unwrap<Session>(env, argv[0]);
  if (s->session == nullptr) return Coded(env, "ERR_INVALID_STATE", "session is not open");
  int size = 0;
  void* data = nullptr;
  int rc = Truth(env, argv[1]) ? sqlite3session_patchset(s->session, &size, &data) : sqlite3session_changeset(s->session, &size, &data);
  if (rc != SQLITE_OK) return Fail(env, s->db->db, rc);
  napi_value out = Bytes(env, data, size);
  sqlite3_free(data);
  return out;
}
napi_value SessionClose(napi_env env, napi_callback_info info) {
  ARGS(1);
  Session* s = Unwrap<Session>(env, argv[0]);
  if (s->session == nullptr) return Coded(env, "ERR_INVALID_STATE", "session is not open");
  CloseSession(s);
  return Undefined(env);
}
struct Apply { napi_env env; napi_value filter; napi_value conflict; };
// applyChangeset(db, bytes, filter?, onConflict?) -> whether it was applied
napi_value ApplyChangeset(napi_env env, napi_callback_info info) {
  ARGS(4);
  Db* d = Unwrap<Db>(env, argv[0]);
  const uint8_t* data = nullptr;
  size_t size = 0;
  ViewBytes(env, argv[1], &data, &size);
  std::vector<uint8_t> copy(data, data + size);
  Apply apply{env, argv[2], argv[3]};
  auto filter = [](void* p, const char* table) -> int {
    auto* a = static_cast<Apply*>(p);
    if (Type(a->env, a->filter) != napi_function) return 1;
    if (Pending(a->env)) return 0;
    std::vector<napi_value> args{Text(a->env, table)};
    napi_value out = nullptr;
    bool yes = false;
    if (!Call(a->env, a->filter, args, &out)) return 0;
    napi_value b;
    napi_coerce_to_bool(a->env, out, &b);
    napi_get_value_bool(a->env, b, &yes);
    return yes ? 1 : 0;
  };
  auto conflict = [](void* p, int kind, sqlite3_changeset_iter*) -> int {
    auto* a = static_cast<Apply*>(p);
    if (Type(a->env, a->conflict) != napi_function) return SQLITE_CHANGESET_ABORT;
    if (Pending(a->env)) return SQLITE_CHANGESET_ABORT;
    std::vector<napi_value> args{Int(a->env, kind)};
    napi_value out = nullptr;
    if (!Call(a->env, a->conflict, args, &out)) return SQLITE_CHANGESET_ABORT;
    return Type(a->env, out) == napi_number ? I32(a->env, out) : -1;
  };
  int rc = sqlite3changeset_apply(d->db, static_cast<int>(copy.size()), copy.data(), filter, conflict, &apply);
  if (Pending(env)) return nullptr;
  if (rc == SQLITE_OK) return Bool(env, true);
  if (rc == SQLITE_ABORT) return Bool(env, false);
  return Fail(env, d->db, rc);
}

// --- backup: backupOpen(db, path, sourceName, targetName); backupStep(b, pages) -> {done, remaining, total}
napi_value BackupOpen(napi_env env, napi_callback_info info) {
  ARGS(4);
  Db* d = Unwrap<Db>(env, argv[0]);
  const std::string path = Str(env, argv[1]), from = Str(env, argv[2]), to = Str(env, argv[3]);
  auto* b = new Backup{};
  int rc = sqlite3_open_v2(path.c_str(), &b->to, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_URI, nullptr);
  if (rc == SQLITE_OK) {
    b->backup = sqlite3_backup_init(b->to, to.c_str(), d->db, from.c_str());
    if (b->backup == nullptr) rc = sqlite3_errcode(b->to);
  }
  if (rc != SQLITE_OK) {
    Fail(env, b->to, rc);
    sqlite3_close_v2(b->to);
    delete b;
    return nullptr;
  }
  return Wrap(env, b, [](napi_env, void* p, void*) {
    auto* b = static_cast<Backup*>(p);
    if (b->backup != nullptr) sqlite3_backup_finish(b->backup);
    if (b->to != nullptr) sqlite3_close_v2(b->to);
    delete b;
  });
}
napi_value BackupStep(napi_env env, napi_callback_info info) {
  ARGS(2);
  Backup* b = Unwrap<Backup>(env, argv[0]);
  int rc = sqlite3_backup_step(b->backup, I32(env, argv[1]));
  napi_value out;
  napi_create_object(env, &out);
  Set(env, out, "remainingPages", Int(env, sqlite3_backup_remaining(b->backup)));
  Set(env, out, "totalPages", Int(env, sqlite3_backup_pagecount(b->backup)));
  if (rc == SQLITE_OK || rc == SQLITE_BUSY || rc == SQLITE_LOCKED) {
    Set(env, out, "done", Bool(env, false));
    return out;
  }
  sqlite3_backup_finish(b->backup);
  b->backup = nullptr;
  if (rc != SQLITE_DONE) Fail(env, b->to, rc);
  sqlite3_close_v2(b->to);
  b->to = nullptr;
  if (rc != SQLITE_DONE) return nullptr;
  Set(env, out, "done", Bool(env, true));
  return out;
}

}  // namespace

napi_value InitSqlite(napi_env env) {
  napi_value out;
  napi_create_object(env, &out);
  const struct { const char* name; napi_callback fn; } functions[] = {
      {"open", Open}, {"close", Close}, {"exec", Exec}, {"prepare", Prepare}, {"finalize", Finalize}, {"alive", Alive},
      {"reset", Reset}, {"paramNames", ParamNames}, {"bind", Bind}, {"step", Step}, {"row", Row}, {"columnNames", ColumnNames},
      {"columns", Columns}, {"sql", Sql}, {"expandedSql", ExpandedSql}, {"changes", Changes}, {"inTransaction", InTransaction},
      {"filename", Filename}, {"dbConfig", DbConfig}, {"limit", Limit}, {"createFunction", CreateFunction},
      {"createAggregate", CreateAggregate}, {"setAuthorizer", SetAuthorizer}, {"createSession", CreateSession},
      {"changeset", Changeset}, {"sessionClose", SessionClose}, {"applyChangeset", ApplyChangeset},
      {"backupOpen", BackupOpen}, {"backupStep", BackupStep}};
  for (const auto& f : functions) {
    napi_value fn;
    napi_create_function(env, f.name, NAPI_AUTO_LENGTH, f.fn, nullptr, &fn);
    Set(env, out, f.name, fn);
  }
  return out;
}

}  // namespace internal_binding
