// SPDX-License-Identifier: MIT
// A single-source C/C++ driver for the pinned YoWASP multi-call binary.
// Neither clang nor lld launches native subprocesses. Both run through the
// same metered Chronolog host, sharing only the guest mount and /tmp.
const std = @import("std");
const String = []const u8;
const Args = std.ArrayList(String);
const alloc = std.heap.wasm_allocator;
const sysroot = "/pkg/cc/lib";
const lib = sysroot ++ "/lib/wasm32-wasip1";
extern "chronolog_proc" fn spawn(body: [*]const u8, len: usize, result: [*]u8, cap: usize) i32;

const Result = struct {
    ok: bool,
    code: ?String = null,
    exitCode: u8 = 1,
    stdoutBase64: String = "",
    stderrBase64: String = "",
};

fn relay(file: std.fs.File, encoded: String) !void {
    const decoder = std.base64.standard.Decoder;
    const bytes = try alloc.alloc(u8, try decoder.calcSizeForSlice(encoded));
    defer alloc.free(bytes);
    try decoder.decode(bytes, encoded);
    try file.writeAll(bytes);
}

fn invoke(args: []const String) !u8 {
    const body = try std.json.stringifyAlloc(alloc, .{
        .package = "llvm",
        .args = args,
        .env = .{ .SOURCE_DATE_EPOCH = "1", .TMPDIR = "/tmp", .PWD = "/mnt" },
        .cwd = "/mnt",
    }, .{});
    defer alloc.free(body);
    const buffer = try alloc.alloc(u8, 1024 * 1024);
    defer alloc.free(buffer);
    const length = spawn(body.ptr, body.len, buffer.ptr, buffer.len);
    if (length < 0 or length > buffer.len) return error.CompilerResponseLimit;
    const parsed = try std.json.parseFromSlice(Result, alloc, buffer[0..@intCast(length)], .{});
    defer parsed.deinit();
    const res = parsed.value;
    if (!res.ok) {
        std.debug.print("cc: /pkg/llvm: {s}\n", .{res.code orelse "spawn failed"});
        return 126;
    }
    try relay(std.io.getStdOut(), res.stdoutBase64);
    try relay(std.io.getStdErr(), res.stderrBase64);
    return res.exitCode;
}

fn path(cwd: String, input: String) !String {
    const absolute = try std.fs.path.resolvePosix(alloc, &.{ cwd, input });
    if (!std.mem.startsWith(u8, absolute, "/mnt/")) return error.PathOutsideMount;
    return absolute;
}

fn eq(a: String, b: String) bool {
    return std.mem.eql(u8, a, b);
}

fn drive() !u8 {
    const args = try std.process.argsAlloc(alloc);
    if (args.len == 2 and eq(args[1], "--version")) return invoke(&.{ "clang", "--version" });
    const cwd = try std.process.getEnvVarOwned(alloc, "PWD");
    var compiler = Args.init(alloc);
    try compiler.appendSlice(&.{
        "clang",               "-cc1",          "-triple", "wasm32-unknown-wasip1", "-emit-obj", "-disable-free",
        "-fvisibility=hidden", "-resource-dir", sysroot,   "-isysroot",             sysroot,
    });
    var source: ?String = null;
    var destination: ?String = null;
    var compile_only = false;
    var wasm_exceptions = false;
    var i: usize = 1;
    while (i < args.len) : (i += 1) {
        const arg = args[i];
        if (eq(arg, "-c")) {
            compile_only = true;
        } else if (eq(arg, "-fwasm-exceptions") or eq(arg, "-fexceptions")) {
            wasm_exceptions = true;
        } else if (eq(arg, "-o") and i + 1 < args.len and destination == null) {
            i += 1;
            destination = try path(cwd, args[i]);
        } else if (arg.len == 3 and std.mem.startsWith(u8, arg, "-O") and
            std.mem.indexOfScalar(u8, "0123sz", arg[2]) != null)
        {
            try compiler.append(arg);
        } else if (std.mem.startsWith(u8, arg, "-std=") or
            (arg.len > 2 and std.mem.startsWith(u8, arg, "-D")))
        {
            try compiler.append(arg);
        } else if (arg.len > 2 and std.mem.startsWith(u8, arg, "-I")) {
            try compiler.appendSlice(&.{ "-I", try path(cwd, arg[2..]) });
        } else if (!std.mem.startsWith(u8, arg, "-") and source == null) {
            source = try path(cwd, arg);
        } else return error.InvalidArguments;
    }
    const src = source orelse return error.InvalidArguments;
    const ext = std.fs.path.extension(src);
    const cpp = eq(ext, ".cc") or eq(ext, ".cpp") or eq(ext, ".cxx");
    if (!cpp and !eq(ext, ".c")) return error.InvalidSource;
    const dest = if (destination) |out| out else try path(cwd, if (compile_only) "a.o" else "a.wasm");
    if (eq(src, dest)) return error.OutputOverwritesSource;
    const obj = if (compile_only) dest else "/tmp/chronolog-cc.o";
    if (cpp) try compiler.appendSlice(&.{ "-internal-isystem", sysroot ++ "/include/c++/v1" });
    if (wasm_exceptions) {
        if (cpp) {
            try compiler.appendSlice(&.{
                "-fcxx-exceptions", "-fexceptions", "-exception-model=wasm",
                "-target-feature", "+exception-handling",
                "-mllvm", "-wasm-enable-eh", "-mllvm", "-wasm-use-legacy-eh=false",
            });
        } else {
            try compiler.appendSlice(&.{
                "-target-feature", "+exception-handling",
                "-mllvm", "-wasm-enable-eh", "-mllvm", "-wasm-enable-sjlj",
                "-mllvm", "-wasm-use-legacy-eh=false",
            });
        }
    }
    try compiler.appendSlice(&.{
        "-internal-isystem", sysroot ++ "/include",
        "-internal-isystem", sysroot ++ "/include/wasm32-wasip1",
        "-o",                obj,
        "-x",                if (cpp) "c++" else "c",
        src,
    });
    const status = try invoke(compiler.items);
    if (compile_only or status != 0) return status;
    var linker = Args.init(alloc);
    try linker.appendSlice(&.{ "wasm-ld", "-m", "wasm32", "-L" ++ lib, lib ++ "/crt1-command.o", obj });
    if (cpp) try linker.appendSlice(&.{ "-lc++", "-lc++abi" });
    if (wasm_exceptions) {
        if (std.fs.accessAbsolute(lib ++ "/libunwind.a", .{})) |_| {
            try linker.append("-lunwind");
        } else |_| {}
    }
    try linker.appendSlice(&.{ "-lc", sysroot ++ "/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a", "-o", dest });
    return invoke(linker.items);
}

pub fn main() u8 {
    return drive() catch |err| {
        std.debug.print("cc: {s}\nusage: cc [-c] [-O2] [-std=...] [-D...] [-I...] file.c|file.cpp [-o output.wasm]\n", .{@errorName(err)});
        return 2;
    };
}
