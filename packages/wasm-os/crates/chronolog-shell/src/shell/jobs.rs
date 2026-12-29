//! Jobs, signals and time, as far as one run has them. A program started with `&` runs beside the
//! shell (`beside.rs`); any other command has run to its end at once. `sleep` takes time on a clock
//! of the shell's own that nothing waits for, so a `sleep ... &` is still running until the shell has
//! slept or waited past it. A signal reaches the shell itself and the programs beside it.
use crate::input::Input;
use crate::coreutils::{access_names, resolve_path};
use crate::processes::{self, Process};
use crate::support::unsupported;
use std::time::{Duration, Instant};
use chronolog_proc_sdk as sdk;
use super::beside::{Beside, Slot, JOBS_AT_ONCE};
use super::{Shell, Token};
use std::io::Write;
use std::rc::Rc;

/// What was started with `&`.
#[derive(Clone)]
pub(super) struct Job {
    /// The number of its process. One that the shell did itself has a number past all processes.
    pub(super) pid: i32,
    status: i32,
    /// When its sleep is over, on the shell's clock.
    ends: f64,
    text: String,
    waited: bool,
    /// Its program, which may still run.
    beside: Option<Rc<Beside>>,
}

/// The signals a script may name.
const SIGNALS: [(i32, &str); 31] = [(1, "HUP"), (2, "INT"), (3, "QUIT"), (4, "ILL"), (5, "TRAP"), (6, "ABRT"), (7, "BUS"), (8, "FPE"),
    (9, "KILL"), (10, "USR1"), (11, "SEGV"), (12, "USR2"), (13, "PIPE"), (14, "ALRM"), (15, "TERM"), (16, "STKFLT"), (17, "CHLD"),
    (18, "CONT"), (19, "STOP"), (20, "TSTP"), (21, "TTIN"), (22, "TTOU"), (23, "URG"), (24, "XCPU"), (25, "XFSZ"), (26, "VTALRM"),
    (27, "PROF"), (28, "WINCH"), (29, "IO"), (30, "PWR"), (31, "SYS")];

/// A signal by its number or name; 0 asks only whether the process is there.
fn signal(word: &str) -> Option<i32> {
    if let Ok(number) = word.parse::<i32>() {
        return (number == 0 || SIGNALS.iter().any(|(n, _)| *n == number)).then_some(number);
    }
    let name = word.to_ascii_uppercase();
    let name = name.strip_prefix("SIG").unwrap_or(&name);
    SIGNALS.iter().find(|(_, n)| *n == name).map(|(n, _)| *n)
}

/// Seconds, as `sleep` and `timeout` take them: `1.5`, `2m`, `infinity`.
fn duration(word: &str) -> Option<f64> {
    if matches!(word, "inf" | "infinity") { return Some(f64::INFINITY); }
    let (number, unit) = match word.char_indices().last()? {
        (at, 's') => (&word[..at], 1.0),
        (at, 'm') => (&word[..at], 60.0),
        (at, 'h') => (&word[..at], 3600.0),
        (at, 'd') => (&word[..at], 86400.0),
        _ => (word, 1.0),
    };
    number.parse::<f64>().ok().filter(|n| *n >= 0.0).map(|n| n * unit)
}

/// The name of the program in a command line.
fn program(line: &str) -> &str {
    let path = line.split(' ').next().unwrap_or(line);
    let name = path.rsplit('/').next().filter(|name| !name.is_empty()).unwrap_or(path);
    name.strip_suffix(".wasm").unwrap_or(name)
}

/// No process has this number or one above it (Linux's PID_MAX_LIMIT).
const PAST_PROCESSES: i32 = 4_194_304;

/// `$$` and `$PPID`. Where processes have no numbers this is the first of all.
pub(super) fn own_ids() -> [i32; 2] {
    sdk::process_ids().unwrap_or([1, 0])
}

impl Shell {
    /// `$$` and `$PPID`: those of the shell that this one is a part of.
    pub(super) fn ids(&self) -> [i32; 2] { self.of.unwrap_or_else(own_ids) }

    /// Keep the job that `tokens` were, which ran with `status`.
    pub(super) fn started(&mut self, tokens: &[Token], status: i32, beside: Option<Rc<Beside>>, stdin: &Rc<Input>, stderr: &mut Vec<u8>) {
        let own = self.background.len() as i32 + if sdk::process_ids().is_some() { PAST_PROCESSES } else { 2 };
        let mut job = Job { pid: beside.as_ref().map_or(own, |beside| beside.pid), status, ends: self.now(), text: String::new(), waited: false, beside };
        if let Some(beside) = &job.beside { job.text.clone_from(&beside.text); }
        // A job that only sleeps has done nothing yet that shows
        if matches!(tokens.first(), Some(Token::Word(w)) if w == "sleep") && !tokens.iter().any(|t| matches!(t, Token::Pipe | Token::AndIf | Token::OrIf)) {
            let mut words = vec!["sleep".to_string()];
            for token in &tokens[1..] {
                match token {
                    Token::Word(w) if !w.contains(['(', '`']) => words.push(self.expand_single(w, stdin, stderr)),
                    _ => break,
                }
            }
            if let Some(seconds) = words[1..].iter().map(|w| duration(w)).sum::<Option<f64>>() {
                job.ends += seconds;
                job.text = words.join(" ");
            }
        }
        self.background.push(job);
    }

    /// Whether the job at `index` still runs or sleeps, and has not been waited for.
    fn runs(&self, index: usize) -> bool {
        let job = &self.background[index];
        !job.waited && (job.ends > self.now() || job.beside.as_ref().is_some_and(|beside| beside.runs()))
    }

    /// Whether a program of a job, or one that was left behind, was not waited for.
    pub(super) fn has_programs(&self) -> bool { self.background.iter().any(|job| job.beside.is_some()) || !self.left.borrow().is_empty() }

    /// How many of those programs still run.
    fn running_programs(&self) -> usize {
        self.background.iter().filter_map(|job| job.beside.as_ref()).filter(|beside| beside.runs()).count() + self.running_left()
    }

    /// Wait until the program of the job at `index` has ended, and pass on what it wrote.
    fn settle(&mut self, index: usize, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        if let Some(beside) = self.background[index].beside.take() { self.background[index].status = self.ended(&beside, stdout, stderr); }
    }

    /// At its end a shell that is a process waits for every program that was started in it, whose output is in
    /// files of the run. A part of another shell goes on without them, as on Linux, and leaves them to that one: it
    /// waits only for those that write into a buffer that ends with it.
    pub(super) fn settle_at_end(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        if !self.inside {
            self.settle_jobs(stdout, stderr);
            self.settle_controlled(stdout, stderr);
            self.settle_awaited_left(stdout, stderr);
            return;
        }
        for index in self.jobs_before..self.background.len() {
            if let Some(beside) = self.background[index].beside.take() { self.leave_behind(beside, true); }
        }
        self.leave_jobs();
        self.settle_collected(stdout, stderr);
    }

    /// Wait for the programs of this shell's own jobs.
    fn settle_jobs(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        for index in self.jobs_before..self.background.len() { self.settle(index, stdout, stderr); }
    }

    /// Before one more program is started beside the shell.
    pub(super) fn make_room(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let mut step = 0.001;
        loop {
            if self.running_programs() < JOBS_AT_ONCE { return; }
            // Until any of them ends: the first may be a server that never does
            self.write_out(stdout, stderr);
            sdk::sleep(step, false);
            step = f64::min(step * 1.5, 0.1);
        }
    }

    /// Let that much time go by. The run's clock goes by the work that others do meanwhile, and jumps ahead
    /// once they all wait.
    pub(super) fn nap(&mut self, seconds: f64) { self.nap_or_signal(seconds, false); }

    /// The same; with `ends` a signal that the shell takes ends it: whether the time went by.
    fn nap_or_signal(&mut self, seconds: f64, ends: bool) -> bool {
        if seconds <= 0.0 { return true; }
        let from = Instant::now();
        let mut whole = true;
        let waits = cfg!(target_os = "wasi") && !self.apart;
        if waits || self.running_programs() > 0 {
            whole = sdk::sleep(seconds.min(1e6), ends);
        }
        let seconds = if whole { seconds } else { from.elapsed().as_secs_f64() };
        if waits { self.slept.set(self.slept.get() + seconds); } else { self.clock += seconds; }
        whole
    }

    /// The seconds slept so far, waited for or counted.
    pub(super) fn napped(&self) -> f64 { self.clock + self.slept.get() }

    /// `sleep seconds...`: whatever runs beside the shell goes on for that long.
    pub(super) fn sleep(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if args.is_empty() {
            let _ = writeln!(stderr, "sleep: missing operand");
            return 1;
        }
        let mut seconds = 0.0;
        for arg in args {
            let Some(one) = duration(arg) else {
                let _ = writeln!(stderr, "sleep: invalid time interval '{arg}'");
                return 1;
            };
            seconds += one;
        }
        self.write_out(stdout, stderr);
        self.nap(seconds);
        for index in self.jobs_before..self.background.len() { if !self.runs(index) { self.settle(index, stdout, stderr); } }
        self.settle_ended_left(stdout, stderr);
        0
    }

    /// `timeout [options] duration command [args...]`. Commands and loops of the
    /// shell stop once their time is over.
    /// A program runs beside the shell, without its terminal, and gets the signal when its time is over.
    pub(super) fn timeout(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut at, mut sends, mut preserve, mut kill_after) = (0, 15, false, f64::INFINITY);
        while let Some(flag) = args.get(at).filter(|a| a.starts_with('-') && a.len() > 1) {
            at += 1;
            preserve |= flag == "--preserve-status";
            let value = if matches!(flag.as_str(), "-s" | "--signal" | "-k" | "--kill-after") {
                at += 1;
                args.get(at - 1).map(|v| (flag.as_str(), v.as_str()))
            } else {
                flag.strip_prefix("--signal=").or_else(|| flag.strip_prefix("-s")).map(|v| ("-s", v))
            };
            let value = value.or_else(|| flag.strip_prefix("--kill-after=").or_else(|| flag.strip_prefix("-k")).map(|v| ("-k", v)));
            match value {
                Some(("-s" | "--signal", value)) => sends = signal(value).unwrap_or(sends),
                Some((_, value)) => kill_after = duration(value).unwrap_or(kill_after),
                None => {}
            }
        }
        let (Some(limit), Some(command)) = (args.get(at), args.get(at + 1)) else {
            let _ = writeln!(stderr, "timeout: missing operand");
            return 125;
        };
        let Some(limit) = duration(limit) else {
            let _ = writeln!(stderr, "timeout: invalid time interval '{limit}'");
            return 125;
        };
        let rest = &args[at + 2..];
        if command == "sleep" && limit > 0.0 && rest.iter().map(|w| duration(w)).sum::<Option<f64>>().is_some_and(|s| s > limit) {
            self.write_out(stdout, stderr);
            self.nap(limit);
            return if preserve || sends == 9 { 128 + sends } else { 124 };
        }
        // As a process of its own: what it changes of the shell, and how it ends, is its own
        let mut child = self.child_of_rest();
        let ends = (limit > 0.0 && limit < 1e6).then(|| Instant::now() + Duration::from_secs_f64(limit));
        child.deadline = [self.deadline, ends].into_iter().flatten().min();
        let slot = Slot::waited();
        if ends.is_some() { child.beside = Some(slot.clone()); }
        // One of the shell's own commands that may wait, at a FIFO, for input or for a file to grow, is ended as a process too
        let waits = ends.is_some() && (self.fifos.get() || rest.iter().any(|word| {
            let path = resolve_path(&self.cwd, word);
            std::fs::metadata(&path).is_ok_and(|meta| crate::access::is_fifo(&meta, &path))
        }) || super::control::follows(args[at + 1..].iter().map(String::as_str)) || command == "yes" || stdin.live())
            && self.find_program(command).is_none_or(|found| !std::path::Path::new(&found).is_file());
        let words: Vec<&str> = args[at + 1..].iter().map(String::as_str).collect();
        let part = waits.then(|| {
            self.write_out(stdout, stderr);
            let collects: *const Vec<u8> = stdout;
            self.as_process(&words, self.shares(stdout, stderr), stdin, |child, out, err| {
                crate::stream::moved(collects, out);
                // `yes` may go on for ever: this process is ended
                if command == "yes" { child.ctl.forked.set(true); }
                child.dispatch(command, rest, stdin, out, err)
            })
        }).flatten();
        let status = if part.is_some() { 0 } else { child.dispatch(command, rest, stdin, stdout, stderr) };
        self.clock = child.clock;
        if let Some(beside) = part.or_else(|| slot.take()) {
            // It is looked at often enough that a short program does not wait for the next time
            let (mut slept, mut step, mut late) = (0.0, 0.001, false);
            while beside.runs() {
                if !late && slept >= limit {
                    late = true;
                    beside.kill(sends);
                }
                if late && slept >= limit + kill_after { beside.kill(9); }
                step = f64::min(step * 1.5, 1.0);
                let next = if late { step } else { step.min(limit - slept) };
                sdk::sleep(next, false);
                slept += next;
            }
            let status = child.ended(&beside, stdout, stderr);
            return if late && !preserve && sends != 9 { 124 } else { status };
        }
        if ends.is_some_and(|at| Instant::now() >= at) { return if preserve || sends == 9 { 128 + sends } else { 124 }; }
        status
    }

    /// Whether the time a `timeout` around this command gave is over; it ends the shell that runs it.
    pub(super) fn out_of_time(&mut self) -> bool {
        if self.exit_requested.is_none() && self.deadline.is_some_and(|at| Instant::now() >= at) { self.exit_requested = Some(124); }
        self.exit_requested.is_some()
    }

    /// The job `%n`, `%%` or a process id names.
    fn job(&self, word: &str) -> Option<usize> {
        let index = match word.strip_prefix('%') {
            Some("" | "%" | "+") => self.background.len().checked_sub(1),
            Some(number) => number.parse::<usize>().ok()?.checked_sub(1),
            None => {
                let pid = word.parse::<i32>().ok()?;
                return self.background.iter().position(|job| job.pid == pid);
            }
        };
        index.filter(|&i| i < self.background.len())
    }

    /// `kill [-s signal | -signal] pid | %job...`
    pub(super) fn kill(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if let Some("-l" | "-L") = args.first().map(String::as_str) {
            let mut rc = 0;
            for word in &args[1..] {
                // A number may be the status of what a signal ended
                let number = signal(word).or_else(|| signal(&word.parse::<i32>().ok()?.checked_sub(128)?.to_string()));
                let _ = match SIGNALS.iter().find(|(n, _)| Some(*n) == number) {
                    Some((_, name)) if word.starts_with(|c: char| c.is_ascii_digit()) => writeln!(stdout, "{name}"),
                    Some((number, _)) => writeln!(stdout, "{number}"),
                    None => {
                        rc = 1;
                        writeln!(stderr, "sh: kill: {word}: invalid signal specification")
                    }
                };
            }
            if args.len() == 1 {
                for (number, name) in SIGNALS { let _ = writeln!(stdout, "{number:2}) SIG{name}"); }
            }
            return rc;
        }
        let mut targets = args;
        let named = match args.first().map(String::as_str) {
            Some("-s" | "-n") => {
                targets = args.get(2..).unwrap_or_default();
                args.get(1).map(String::as_str)
            }
            Some("--") => None,
            Some(flag) if flag.starts_with('-') => {
                targets = &args[1..];
                Some(&flag[1..])
            }
            _ => None,
        };
        if targets.first().is_some_and(|a| a == "--") { targets = &targets[1..]; }
        let Some(number) = named.map_or(Some(15), signal) else {
            let _ = writeln!(stderr, "sh: kill: {}: invalid signal specification", named.unwrap_or_default());
            return 1;
        };
        if targets.is_empty() {
            let _ = writeln!(stderr, "kill: usage: kill [-s sigspec | -signum] pid | jobspec ...");
            return 2;
        }
        let mut rc = 0;
        for target in targets {
            let pid = target.parse::<i32>().ok();
            if pid == Some(own_ids()[0]) {
                // Of a subshell this is the shell around it, which finds it once the subshell has ended
                if number == 19 { sdk::kill(own_ids()[0], number); }
                else if self.is_process || self.of_own { self.signalled(number, stdin, stdout, stderr); }
                else if number != 0 { sdk::leave_signal(number); }
                continue;
            }
            let now = self.now();
            let found = if let Some(sent) = self.kill_job(target, number) {
                sent
            } else if target == "0" {
                for job in &mut self.background {
                    if let Some(beside) = &job.beside { beside.kill(number); }
                    if number != 0 && job.ends > now { (job.status, job.ends) = (128 + number, now); }
                }
                true
            } else if let Some(index) = self.job(target) {
                let runs = self.runs(index);
                let job = &mut self.background[index];
                if let (true, Some(beside)) = (runs, &job.beside) {
                    beside.kill(number)
                } else if job.ends > now {
                    if number != 0 && !sdk::harmless(number) && !sdk::stops(number) { (job.status, job.ends) = (128 + number, now); }
                    true
                } else {
                    // One that ended and was not waited for takes a signal, but is not there
                    number != 0 && !job.waited
                }
            } else if pid.is_some_and(|pid| processes::NUMBERS.contains(&pid)) {
                // One of another job, or of somebody else
                match processes::signal(&self.env, target, number) {
                    Ok(()) => {
                        if number == 9 { self.ctl.killed.borrow_mut().extend(pid); }
                    }
                    Err(why) => {
                        let _ = writeln!(stderr, "sh: kill: ({target}) - {why}");
                        rc = 1;
                    }
                }
                continue;
            } else {
                // Any other process of this job
                pid.is_some_and(|pid| pid > 0 && sdk::kill(pid, number))
            };
            if !found {
                let _ = match target.starts_with('%') {
                    true => writeln!(stderr, "sh: kill: {target}: no such job"),
                    false => writeln!(stderr, "sh: kill: ({target}) - No such process"),
                };
                rc = 1;
            }
        }
        rc
    }

    /// The shell got the signal `number`: its trap runs, or it ends.
    fn signalled(&mut self, number: i32, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        if number == 0 { return; }
        let Some(action) = self.traps.get(&number).cloned() else {
            if sdk::harmless(number) { return; }
            if self.ctl.interactive.get() {
                // It ends what runs, and the other ones the shell does nothing about
                if number == super::control::SIGINT { self.ctl.interrupted.set(true); }
                if matches!(number, 2 | 3 | 15) || sdk::stops(number) { return; }
            }
            if sdk::stops(number) {
                sdk::kill(own_ids()[0], 19);
                return;
            }
            // Nothing runs after KILL
            if number == 9 { self.exit_trap = None; }
            self.ctl.exits.set(true);
            self.exit_requested = Some(128 + number);
            return;
        };
        if action.is_empty() { return; }
        // Not again while it runs
        Rc::make_mut(&mut self.traps).remove(&number);
        // What it runs does not change `$?`
        let status = self.last_status;
        self.eval(&action, stdin, stdout, stderr);
        self.last_status = status;
        Rc::make_mut(&mut self.traps).entry(number).or_insert(action);
    }

    /// The signals that its traps ignore.
    pub(super) fn ignores(&self) -> u64 {
        self.traps.iter().filter(|(_, action)| action.is_empty()).fold(0, |all, (number, _)| all | 1u64 << (number - 1))
    }

    /// Say which signals this shell takes, where it is a process.
    pub(super) fn tell_signals(&self) {
        if !self.is_process { return; }
        // What a trap ignores, the programs that this shell starts ignore, too
        let (mut taken, mut own, ignored) = (0, 0, self.ignores());
        if self.ctl.interactive.get() {
            (taken, own) = (1 << (super::control::SIGINT - 1), 1 << 2 | 1 << 14);
            if self.ctl.terminal.get().is_some() { own |= super::control::SHELL_IGNORES; }
            if self.ctl.editing.get() { taken |= 1 << 27; }
        }
        for (number, _) in self.traps.iter().filter(|(_, action)| !action.is_empty()) { taken |= 1u64 << (number - 1); }
        sdk::take_signals(taken & !ignored, ignored, own);
    }

    /// Do what the traps say for the signals that came: the last of them.
    pub(super) fn take_signals(&mut self, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Option<i32> {
        // Also in a part of an interactive shell that is no process of its own, Ctrl-C ends what runs
        if self.ctl.interactive.get() && !self.traps.contains_key(&2) && sdk::pending(2) {
            sdk::forget(2);
            // After the terminal's `^C`
            if !self.ctl.interrupted.replace(true) { let _ = writeln!(stderr); }
        }
        if !self.is_process { return None; }
        let mut last = None;
        while self.exit_requested.is_none() {
            let Some(number) = sdk::next_signal() else { break };
            self.signalled(number, stdin, stdout, stderr);
            last = Some(number);
        }
        last
    }

    /// `wait [-n] [pid | %job...]`: the status is the last operand's.
    pub(super) fn wait(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if self.monitor { return self.wait_jobs(args, stdin, stdout, stderr); }
        let next = args.first().is_some_and(|a| a == "-n");
        let ids = &args[usize::from(next)..];
        if ids.is_empty() {
            if !next {
                for index in 0..self.background.len() {
                    let status = self.waited_for(index, stdin, stdout, stderr);
                    if !self.background[index].waited { return status; }
                }
                return 0;
            }
            // One that has ended comes before one that still runs
            let first = (0..self.background.len()).filter(|&i| !self.background[i].waited).min_by(|&a, &b| {
                let ends = |i: usize| (self.background[i].ends, self.background[i].beside.as_ref().is_some_and(|beside| beside.runs()));
                let (a, b) = (ends(a), ends(b));
                a.0.total_cmp(&b.0).then(a.1.cmp(&b.1))
            });
            return first.map_or(127, |index| self.waited_for(index, stdin, stdout, stderr));
        }
        let mut status = 0;
        for id in ids {
            status = match self.job(id) {
                Some(index) => self.waited_for(index, stdin, stdout, stderr),
                None => {
                    let _ = writeln!(stderr, "sh: wait: {id} is not a child of this shell");
                    127
                }
            };
        }
        status
    }

    /// A signal that has a trap ends the wait; the job is then still to be waited for.
    fn waited_for(&mut self, index: usize, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if let Some(beside) = self.background[index].beside.clone() {
            self.write_out(stdout, stderr);
            if !beside.wait_end() { return self.take_signals(stdin, stdout, stderr).map_or(0, |number| 128 + number); }
        }
        self.settle(index, stdout, stderr);
        let Job { status, ends, .. } = self.background[index];
        self.background[index].waited = true;
        if ends.is_finite() {
            self.write_out(stdout, stderr);
            if !self.nap_or_signal(ends - self.now(), true) {
                self.background[index].waited = false;
                return self.take_signals(stdin, stdout, stderr).map_or(0, |number| 128 + number);
            }
        }
        status
    }

    /// `jobs [-p]`: those still running.
    pub(super) fn jobs(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        // A subshell has the list of the shell around it
        if self.monitor || !self.ctl.jobs.borrow().list.is_empty() { return self.list_jobs(args, stdout, stderr); }
        let running: Vec<usize> = (0..self.background.len()).filter(|&index| self.runs(index)).collect();
        for (at, &index) in running.iter().enumerate() {
            let _ = if args.first().is_some_and(|a| a == "-p") {
                writeln!(stdout, "{}", self.background[index].pid)
            } else {
                let mark = match running.len() - at { 1 => '+', 2 => '-', _ => ' ' };
                writeln!(stdout, "[{}]{mark}  {:<27}{} &", index + 1, "Running", self.background[index].text)
            };
        }
        0
    }

    /// `fg [job]` and `bg [job]` in a shell with `set -m`. No job here is ever stopped, so one that is to go on does.
    pub(super) fn bring_on(&mut self, cmd: &str, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if !self.monitor {
            let _ = writeln!(stderr, "sh: {cmd}: no job control");
            return 1;
        }
        if !self.ctl.jobs.borrow().list.is_empty() || self.background.is_empty() { return self.bring_job(cmd, args, stdout, stderr); }
        let running = |shell: &Self, index: usize| shell.runs(index);
        let index = match args.first() {
            Some(word) => self.job(word),
            None => (0..self.background.len()).rev().find(|&index| running(self, index)),
        };
        let Some(index) = index.filter(|&index| running(self, index)) else {
            let _ = writeln!(stderr, "sh: {cmd}: {}: no such job", args.first().map_or("current", String::as_str));
            return 1;
        };
        if cmd == "bg" {
            let _ = writeln!(stderr, "sh: bg: job {} already in background", index + 1);
            return 0;
        }
        let _ = writeln!(stdout, "{}", self.background[index].text);
        self.waited_for(index, stdin, stdout, stderr)
    }

    /// `disown [-ar] [%job | pid...]`: the job is no longer the shell's to list or wait for.
    pub(super) fn disown(&mut self, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        if self.monitor { return self.disown_jobs(args, stderr); }
        let named: Vec<&String> = args.iter().filter(|a| !matches!(a.as_str(), "-a" | "-r" | "-h")).collect();
        // `-h` only keeps a hangup from it, and none comes
        if args.iter().any(|a| a == "-h") { return 0; }
        let chosen: Vec<usize> = if args.iter().any(|a| a == "-a" || a == "-r") {
            (0..self.background.len()).collect()
        } else if named.is_empty() {
            self.background.len().checked_sub(1).into_iter().collect()
        } else {
            let mut chosen = Vec::new();
            for word in named {
                let Some(index) = self.job(word) else {
                    let _ = writeln!(stderr, "sh: disown: {word}: no such job");
                    return 1;
                };
                chosen.push(index);
            }
            chosen
        };
        // Its number stays taken
        for index in chosen { self.background[index].waited = true; }
        0
    }

    /// The processes of the OS outside this job. Those this shell killed are gone, though the log hears of it only when the run ends.
    fn elsewhere(&self, cmd: &str, stderr: &mut Vec<u8>) -> Vec<Process> {
        match processes::others(&self.env) {
            Ok(mut found) => {
                found.retain(|process| !self.ctl.killed.borrow().contains(&process.number));
                found
            }
            Err(why) => {
                let _ = writeln!(stderr, "{cmd}: the processes of the OS: {why}");
                Vec::new()
            }
        }
    }

    /// `pgrep [-flxc] pattern` and `pkill [-signal] [-fx] pattern`, among the shell's jobs that
    /// still run and the other processes of the OS.
    pub(super) fn pgrep(&mut self, cmd: &str, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut full, mut names, mut exact, mut count, mut sends, mut pattern) = (false, false, false, false, 15, None);
        for arg in args {
            match arg.as_str() {
                "-f" | "--full" => full = true,
                "-l" | "--list-name" if cmd == "pgrep" => names = true,
                "-x" | "--exact" => exact = true,
                "-c" | "--count" => count = true,
                flag if flag.starts_with('-') => match signal(&flag[1..]).filter(|_| cmd == "pkill") {
                    Some(number) => sends = number,
                    None => {
                        let _ = writeln!(stderr, "{cmd}: unsupported option {flag}");
                        return 2;
                    }
                },
                _ if pattern.is_none() => pattern = Some(arg),
                _ => {
                    let _ = writeln!(stderr, "{cmd}: only one pattern can be provided");
                    return 2;
                }
            }
        }
        let Some(pattern) = pattern else {
            let _ = writeln!(stderr, "{cmd}: no matching criteria specified");
            return 2;
        };
        let pattern = if exact { format!("^(?:{pattern})$") } else { pattern.clone() };
        let Ok(regex) = regex::Regex::new(&pattern) else {
            let _ = writeln!(stderr, "{cmd}: invalid regular expression");
            return 2;
        };
        self.poll_jobs();
        let found: Vec<(i32, String)> = self.background.iter().enumerate()
            .filter(|(index, _)| self.runs(*index))
            .map(|(_, job)| (job.pid, job.text.clone()))
            .chain(self.listed_processes().into_iter().map(|(pid, _, text)| (pid, text)))
            // One in brackets is a copy that programs are started from, and nobody's to end by name
            .chain(self.elsewhere(cmd, stderr).into_iter().filter(|process| !process.args.starts_with('[')).map(|process| (process.number, process.args)))
            .filter(|(_, text)| regex.is_match(if full { text } else { program(text) }))
            .collect();
        for (pid, text) in &found {
            if cmd == "pkill" {
                self.kill(&["-s".into(), sends.to_string(), pid.to_string()], stdin, stdout, stderr);
            } else if !count {
                let name = if names { format!(" {}", program(text)) } else { String::new() };
                let _ = writeln!(stdout, "{pid}{name}");
            }
        }
        if count { let _ = writeln!(stdout, "{}", found.len()); }
        i32::from(found.is_empty())
    }

    /// `ps [-e|-A|-f|-ef|ax|aux] [-p pid,...] [-o pid,ppid,user,stat,comm,args]`: the shell, its jobs
    /// that still run, `ps` itself and the other processes of the OS. The usual columns that
    /// the shell has no figure for hold `-`.
    pub(super) fn ps(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut columns, mut pids): (Vec<(String, String)>, Option<Vec<i32>>) = (Vec::new(), None);
        let (mut full, mut bsd, mut users) = (false, false, false);
        let mut i = 0;
        while let Some(arg) = args.get(i) {
            i += 1;
            match arg.as_str() {
                "-e" | "-A" | "-a" | "-x" | "-ax" => {}
                "-f" | "-ef" => full = true,
                "ax" => bsd = true,
                "aux" | "-aux" => users = true,
                "-o" | "-p" => {
                    let Some(value) = args.get(i) else {
                        let _ = writeln!(stderr, "ps: option requires an argument -- '{}'", &arg[1..]);
                        return 1;
                    };
                    i += 1;
                    if arg == "-p" {
                        let Ok(found) = value.split(',').map(|p| p.trim().parse()).collect() else {
                            let _ = writeln!(stderr, "ps: process ID list syntax error");
                            return 1;
                        };
                        pids = Some(found);
                        continue;
                    }
                    // `name=heading`; an empty heading for every column leaves the line out
                    for column in value.split(',') {
                        let (name, heading) = column.split_once('=').map_or((column, None), |(n, h)| (n, Some(h)));
                        let usual = match name {
                            "pid" => "PID",
                            "ppid" => "PPID",
                            "user" => "USER",
                            "stat" => "STAT",
                            "comm" => "COMMAND",
                            "args" | "cmd" => if name == "cmd" { "CMD" } else { "COMMAND" },
                            _ => {
                                let _ = writeln!(stderr, "ps: {}", unsupported(format!("unsupported column {name}")));
                                return 1;
                            }
                        };
                        columns.push((name.into(), heading.unwrap_or(usual).into()));
                    }
                }
                _ => {
                    let _ = writeln!(stderr, "ps: {}", unsupported(format!("unsupported option {arg}")));
                    return 1;
                }
            }
        }
        if columns.is_empty() {
            // A heading without a name here is a column of `-`
            let usual = if users {
                "USER:user PID:pid %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND:args"
            } else if full {
                "UID:user PID:pid PPID:ppid C STIME TTY TIME CMD:args"
            } else if bsd {
                "PID:pid TTY STAT TIME COMMAND:args"
            } else {
                "PID:pid TTY TIME CMD:comm"
            };
            columns = usual.split(' ').map(|column| {
                let (heading, name) = column.split_once(':').unwrap_or((column, ""));
                (name.into(), heading.into())
            }).collect();
        }
        let user = access_names(&self.identity).0;
        // `ps`, which the shell does itself, comes after every job
        let [own, parent] = own_ids();
        let mut processes = vec![(own, parent, "S".to_string(), "sh".to_string(), user.clone())];
        processes.extend(self.background.iter().enumerate()
            .filter(|(index, _)| self.runs(*index))
            .map(|(_, job)| (job.pid, own, if job.beside.is_some() { "R" } else { "S" }.to_string(), job.text.clone(), user.clone())));
        self.poll_jobs();
        processes.extend(self.listed_processes().into_iter().map(|(pid, state, text)| (pid, own, state.to_string(), text, user.clone())));
        let last = if sdk::process_ids().is_some() { PAST_PROCESSES } else { 2 } + self.background.len() as i32;
        processes.push((last, own, "R".to_string(), std::iter::once("ps").chain(args.iter().map(String::as_str)).collect::<Vec<_>>().join(" "), user));
        // Whoever asks for processes of this job alone reads nothing of the others
        if pids.as_ref().is_none_or(|pids| pids.iter().any(|pid| processes::NUMBERS.contains(pid))) {
            processes.extend(self.elsewhere("ps", stderr).into_iter().map(|p| (p.number, p.parent, p.state, p.args, p.user)));
        }
        if let Some(pids) = &pids { processes.retain(|p| pids.contains(&p.0)); }
        let rows: Vec<Vec<String>> = processes.iter().map(|(pid, parent, state, line, user)| columns.iter().map(|(name, _)| match name.as_str() {
            "" => "-".to_string(),
            "user" => user.to_string(),
            "pid" => pid.to_string(),
            "ppid" => parent.to_string(),
            "stat" => state.clone(),
            "comm" => program(line).to_string(),
            _ => line.clone(),
        }).collect()).collect();
        let headed = columns.iter().any(|(_, heading)| !heading.is_empty());
        let width = |at: usize| {
            let least = if columns[at].0.ends_with("pid") { 7 } else { 0 };
            rows.iter().map(|row| row[at].len()).chain([columns[at].1.len(), least]).max().unwrap_or(0)
        };
        let widths: Vec<usize> = (0..columns.len()).map(width).collect();
        let heading: Vec<String> = columns.iter().map(|c| c.1.clone()).collect();
        for row in headed.then_some(&heading).into_iter().chain(&rows) {
            let cells: Vec<String> = row.iter().enumerate().map(|(at, cell)| {
                let width = widths[at];
                if columns[at].0.ends_with("pid") { format!("{cell:>width$}") } else if at + 1 == row.len() { cell.clone() } else { format!("{cell:<width$}") }
            }).collect();
            let _ = writeln!(stdout, "{}", cells.join(" "));
        }
        i32::from(rows.is_empty())
    }

    pub(super) fn trap(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        if args.is_empty() || args[0] == "-p" {
            let names = args.get(1..).unwrap_or_default();
            let asked = |name: &str| names.is_empty() || names.iter().any(|n| n == name || n.strip_prefix("SIG") == Some(name) || name == "EXIT" && n == "0");
            let signals = SIGNALS.iter().filter_map(|(number, name)| Some((*name, "SIG", self.traps.get(number)?)));
            let ends = [("EXIT", self.exit_trap.as_ref()), ("ERR", self.error_trap.as_ref())].into_iter().filter_map(|(name, body)| Some((name, "", body?)));
            for (name, prefix, body) in ends.chain(signals).filter(|(name, ..)| asked(name)) {
                let _ = writeln!(stdout, "trap -- '{}' {prefix}{name}", body.replace('\'', "'\\''"));
            }
            return 0;
        }
        let args = if args[0] == "--" { &args[1..] } else { args };
        if args.len() < 2 {
            let _ = writeln!(stderr, "trap: expected action and signal");
            return 2;
        }
        for name in &args[1..] {
            let action = (args[0] != "-").then(|| args[0].clone());
            if name == "EXIT" || name == "0" {
                self.exit_trap = action;
                continue;
            }
            if name == "ERR" {
                self.error_trap = action;
                continue;
            }
            let Some(number) = signal(name).filter(|n| !matches!(n, 9 | 19)) else {
                let _ = writeln!(stderr, "trap: unsupported signal {name}");
                return 2;
            };
            match action {
                Some(action) => { Rc::make_mut(&mut self.traps).insert(number, action); }
                None => { Rc::make_mut(&mut self.traps).remove(&number); }
            }
        }
        self.tell_signals();
        0
    }

    /// What a subshell keeps of the traps: the signals the shell ignores.
    pub(super) fn inherited_traps(&mut self) {
        if self.traps.values().any(|action| !action.is_empty()) {
            Rc::make_mut(&mut self.traps).retain(|_, action| action.is_empty());
        }
    }
}
