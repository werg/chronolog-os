// SPDX-License-Identifier: MIT
// Browser-safe: plain words for every code the OS can surface. A failure reaches a person as a
// code (`OS_EXEC_REFUSED:proc:compute_denied`, `vfs:path_locked`, `wasi:fuel_exhausted`,
// `chronolog:unauthorized`) or as a shell line (`sh: foo: command not found`). `explainFailure`
// turns either into `{ code, codes, title, next, details, kind }`: a sentence that says what
// happened, the next thing to try, and the code itself, kept for a details line. It reads codes
// only, never an engine's exception text, so the same failure reads the same in every browser.
import { passesByItself, STOP_MESSAGES } from './stop-codes.ts'

export { passesByItself }

/**
 * The ways a failure is shown: a limit, a refusal by rule, missing content, a network failure, a
 * bug, or `pending`: nothing failed, the page waits for something another member brings (show it
 * as progress, not as an error).
 */
export const FAILURE_KINDS = Object.freeze(['limit-time', 'limit-memory', 'limit-size', 'denied', 'not-found', 'invalid',
  'conflict', 'network', 'unavailable', 'internal', 'pending'])

// The time limit, as DX19 words it: a program past its CPU limit gets SIGXCPU and exits with
// 128 + 24. Limits come from the package (`tool.limits`); there is no command to raise them.
export const CPU_LIMIT_STATUS = 152
export const TIME_LIMIT = Object.freeze({
  title: 'This program reached its time limit.',
  next: 'Press Ctrl-C to stop a running job; very long work may need a higher limit set by its package.',
})
export const MEMORY_LIMIT = Object.freeze({
  title: 'This program ran out of memory.',
  next: 'Try smaller input, or split the work into steps.',
})

const ASK_OWNER = 'Ask the owner or an admin of this page.'
const RETRY = 'Try again. If it keeps happening, reload the page.'
const RELOAD = 'Reload the page to get the current version.'
const BUG = 'This is a bug in the OS or the app, not something you did. Reload the page; if it keeps happening, report the code below.'

export type FailureKind = typeof FAILURE_KINDS extends readonly (infer K)[] ? K : never
/** How one code reads. */
export type FailureEntry = Readonly<{ kind: FailureKind, title: string, next: string }>

const t = (kind: FailureKind, title: string, next: string): FailureEntry => Object.freeze({ kind, title, next })
const KEY_WAIT = t('pending', 'Waiting for access to older content from another member…', 'It continues by itself once a member who has it is online.')
const time = t('limit-time', TIME_LIMIT.title, TIME_LIMIT.next)
// The whole run's limit, not one program's: the OS's, which its owner sets.
const runTime = t('limit-time', 'This command reached the time limit of this page.', 'Split the work into steps. The owner of the page can raise the limit for everyone: policy.maxFuel in chronolog.env.json.')
const memory = t('limit-memory', MEMORY_LIMIT.title, MEMORY_LIMIT.next)
const stack = t('limit-memory', 'This program went too deep (too much recursion) and was stopped.', 'Check for a function that calls itself without end, or use a loop.')
const output = t('limit-size', 'This command printed more than the terminal keeps.', 'Send the output to a file (command > out.txt) and open that.')
const input = t('limit-size', 'The input is too large for this command.', 'Use a smaller file, or split it.')
const denied = (title: string, next = ASK_OWNER) => t('denied', title, next)
const missing = (title: string, next: string) => t('not-found', title, next)
const invalid = (title: string, next = 'Check the command and try again.') => t('invalid', title, next)
const conflict = (title: string, next = 'Look at the current state and try again.') => t('conflict', title, next)
const unavailable = (title: string, next = RETRY) => t('unavailable', title, next)
const network = (title: string, next = RETRY) => t('network', title, next)
const internal = (title: string) => t('internal', title, BUG)

/** Codes a person can meet, each with plain words and a next step. */
// The in-OS pip builds a C extension from its source when the image has cc (DX19, c4f3190).
const BUILD_HERE = 'Use a built-in wheel (pip list), or run pip install <name> in a terminal: pip builds a C extension from its source when the image has the C compiler.'

export const ERROR_MESSAGES = Object.freeze(({
  // Limits (Chronolog's metering, the WASI runner, the process tree, the notebook kernel)
  'wasi:fuel_exhausted': runTime,
  'vm:fuel_exhausted': t('limit-size', 'This changed more at once than the page allows, so nothing of it was recorded.', 'Do it in smaller parts. The owner of the page can raise the limit: factFuel of its domain.'),
  'vm:limit': time,
  FUEL_EXHAUSTED: time,
  VERIFIER_FUEL_CEILING_EXCEEDED: time,
  'proc:fuel_budget': time,
  'proc:halt_budget_exceeded': time,
  // A sliced job's step that used the job's fuel: the job ends with SIGXCPU
  'proc:wasi:wasm_continuation_fuel_exhausted': time,
  'kernel:budget': time,
  REDUCER_STUCK: t('limit-time', 'A step ran too long on this device and was stopped before anything was recorded.', RETRY),
  OPERATIONAL_TIMEOUT: t('limit-time', 'This took too long to finish here, so nothing was recorded.', RETRY),
  'wasi:memory_limit': memory,
  // A module that declares more memory than its run may use (recorded as vm:limit)
  WASM_MEMORY_LIMIT_EXCEEDED: memory,
  'wasi:host_limit': memory,
  'wasi:stack_exhausted': stack,
  'vm:stack_exhausted': stack,
  STACK_EXHAUSTED: stack,
  'wasi:output_limit': output,
  'wasi:output_too_large': output,
  'wasi:input_limit': input,
  'wasi:too_many_queries': t('limit-size', 'This program looked up too many different things in one go, so it was stopped.', 'Let it work on fewer files or rows at once.'),
  'kernel:source_limit': t('limit-size', 'This cell is too long.', 'Split it into several cells.'),
  'proc:spawn_limit': t('limit-size', 'This program started too many processes.', 'Stop some jobs and try again.'),
  'proc:inbox_full': t('limit-size', 'This program has too much input waiting.', 'Wait for it to catch up, or press Ctrl-C to stop it.'),
  'proc:input_waiting': t('pending', 'The program has not read all of your input yet.', 'The rest follows when it does. Press Ctrl-C to drop it.'),
  'proc:input_unread': t('limit-size', 'The program ended before it read all of your input.', 'The rest was not sent.'),
  'chronolog:too_many_writes': t('limit-size', 'This command tried to change too many things at once.', 'Split the work into smaller steps.'),
  // writeTree's file list (a blob the OS's pip link writes) did not parse: a bug, not the visitor's input.
  'chronolog:no_space': t('limit-size', 'This command keeps more at one time than a page allows.', 'Write less in one command, or remove what it no longer needs.'),
  'vfs:invalid_tree': internal('The files could not be written because their list was not valid.'),
  'vfs:file_too_large': t('limit-size', 'This file is larger than the drive allows.', 'Use a smaller file, or split it.'),
  'http:too_large': t('limit-size', 'The download is larger than a program may fetch (8 MB).', 'Fetch a smaller file.'),
  'http:undeliverable': t('limit-size', 'The program could not take in the answer.', 'The answer may be too large for it. Ask for less, or save it with curl -o.'),
  'http:truncated': t('limit-size', 'The download was cut off at its size limit.', 'Fetch a smaller file.'),
  IMPORT_SIZE: t('limit-size', 'That file is too large to import.', 'Use a smaller file.'),
  NPM_GRAPH_LIMIT: t('limit-size', 'This npm package needs too many other packages to install here.', 'Pick a smaller package.'),

  // Who may do what
  'chronolog:unauthorized': denied('This program asked for something it is not allowed to do here.', 'Run it in a local terminal, or ask the owner or an admin of this page.'),
  'os:admin_only': denied('Only an admin of this page can do that.'),
  'os:not_owner': denied('Only the person who started this can change it.', 'Ask them, or open your own copy.'),
  'os:write_denied': denied('You cannot change files here.', 'Open a local terminal to work on your own copy, or ask the owner or an admin of this page.'),
  UNAUTHORIZED_WRITE: denied('You cannot change that part of the page.', 'Open a local terminal to work on your own copy, or ask the owner or an admin of this page.'),
  'os:undeclared_write': denied('This command tried to change something it did not ask for.', 'Run it in a local terminal.'),
  'os:refused': denied('The OS refused this command.'),
  'os:sudo_exec_unsupported': denied('A terminal program cannot run as root.', 'Run it without sudo.'),
  'os:sudo_execute_outside_run': denied('Root access applies to one approved command only.', 'Ask for approval again with sudo.'),
  // Moderation on a shared page (os-services-topic.ts voters; the Desktop's window manager and page log)
  'sudo:voter_not_allowed': denied('Only members of this page ask for root or vote on it.', 'Ask a member to run the command.'),
  'wm:guest_read_only': denied('An administrator made this window watch-only for guests.', 'Watch it, or open the app just for you.'),
  'wm:room_full': denied('The shared desktop is full.', 'Close one of your windows, or open this one just for you.'),
  'wm:window_limit': denied('You have as many shared windows as you can have.', 'Close one of yours first.'),
  'wm:not_window_owner': denied('Only the window’s owner or an administrator can change that.'),
  'wm:access_unsupported': invalid('Only app windows can be made watch-only.', 'For terminals, turn off guest terminals in Who can do what.'),
  'wm:admin_only': denied('Only an administrator of this page can do that.'),
  'wm:kick_admin': denied('An administrator cannot be kicked.', 'Ask the page owner to change their role first.'),
  OS_ACCOUNT_REFUSED: denied('This account could not be set up here.'),
  OS_INSTALL_PACKAGE_REFUSED: denied('This package could not be installed here.'),
  OS_EXEC_REFUSED: denied('This program could not start.', 'Check the command. If it should be allowed, ask the owner or an admin of this page.'),
  OS_UPGRADE_REFUSED: denied('The OS update was refused.'),
  PROC_TREE_REFUSED: denied('The process could not be changed.'),
  'wasi:another_writer': denied('This program would act for somebody else, so only their device may run this step.', 'Ask them to open it, or start your own copy.'),
  'proc:compute_denied': denied('Only people the owner allows may run this program’s next step.', 'Open your own copy (fork it), or ask the owner.'),
  'proc:deliver_denied': denied('You cannot type into this program.', 'Open your own copy (fork it), or ask the person who started it.'),
  'proc:signal_denied': denied('You cannot stop this program.', 'Ask the person who started it.'),
  'proc:fork_denied': denied('You cannot copy this program.', 'Ask the person who started it.'),
  'proc:template_admin_required': denied('Only a room administrator can boot a shared warm template.', 'Your workspace will start a fresh instance instead.'),
  'proc:resize_denied': denied('You cannot resize this program’s terminal.', 'Ask the person who started it.'),
  'proc:not_owner': denied('Only the person who started this program can do that.', 'Ask them, or open your own copy.'),
  'proc:path_denied': denied('This program may not use that file.', 'Use a file in your home folder or /mnt/shared.'),
  'proc:topic_denied': denied('This program may not use that part of the page.'),
  'proc:http_owner_required': denied('Only someone signed in can let a program use the network.', 'Sign in, then run it again.'),
  'vfs:admin_only': denied('Only an admin of this page can change this folder.'),
  'vfs:home_denied': denied('That is someone else’s home folder.', 'Use your own home folder or /mnt/shared.'),
  'vfs:path_locked': denied('This file is locked.', 'Make a copy and change that.'),
  'vfs:topic_denied': denied('This drive cannot be changed from here.'),
  'sql:not_authorized': denied('You cannot change this database.'),
  HTTP_HANDLE_DENIED: denied('This program may not use that saved login.', 'Ask the owner which logins it may use.'),
  HTTP_PROJECTION_DENIED: denied('The site refused this request.', 'Check the address.'),
  'http:denied': denied('The network request was not approved.', 'Run it again and choose Allow when asked.'),
  'http:unavailable': denied('Network access is only available in a resumable process.', 'Run the command directly in the terminal (outside a pipe) so the owner can approve it.'),
  'http:redirect': network('The site tried to send the program somewhere else, which is not allowed.', 'Use the final address directly.'),
  HTTP_APPROVAL_REQUIRED: denied('Network use needs someone to approve it, and nobody can right now.', 'Open the page as its owner to approve network use.'),
  REGISTRY_PUBLISHER_UNTRUSTED: denied('This package comes from a publisher this page does not trust.', ASK_OWNER),
  REGISTRY_RELEASE_UNTRUSTED: denied('This package release is not signed by a trusted publisher.', ASK_OWNER),
  REGISTRY_ATTEST_REFUSED: denied('The package check was refused.'),
  REGISTRY_PUBLISH_REFUSED: denied('Publishing this package was refused.'),
  ENV_PUBLISHER_UNTRUSTED: denied('A package in this setup comes from an untrusted publisher.'),
  CORE_LOCK_UNTRUSTED: denied('This OS build is not from a trusted source.'),
  // The compiler that makes a program pausable (proc-tree): a program it cannot transform is not started.
  WASM_CONTINUATION_UNSUPPORTED: denied('This program uses something the OS cannot pause and resume, so it was not started.', 'Rebuild it for wasm32-wasi without that feature, or use another program.'),
  WASM_CONTINUATION_TRANSFORM_INVALID: internal('The OS could not prepare this program to run, so it was not started.'),
  WASM_CONTINUATION_POLLS_INVALID: internal('The OS asked for a way of pausing this program that does not exist, so it was not started.'),
  TOOL_BUILDS_INDEX_INVALID: internal('The prebuilt tool index for this OS image is not valid.'),
  IMAGE_BUILD_FILE_MISSING: internal('A prebuilt tool file for this OS image is missing.'),
  IMAGE_BUILD_MISMATCH: internal('A prebuilt tool file did not match its expected checksum.'),
  WASM_EXNREF_UNSUPPORTED: unavailable(
    'This program requires WebAssembly exception handling (exnref), which this browser or engine does not support.',
    "Open in Chrome/Edge 137+, Firefox 131+, Safari 18.4+, or Electron 37+. In older Electron or embedded Chromium, pass app.commandLine.appendSwitch('js-flags', '--experimental-wasm-exnref').",
  ),
  WASM_MODULE_REJECTED: denied('This program uses something the OS cannot run safely, so it was not started.', 'Rebuild it for wasm32-wasi without that feature, or use another program.'),
  'wasi:module_rejected': denied('This program uses something the OS cannot run safely, so it was not started.', 'Rebuild it for wasm32-wasi without that feature, or use another program.'),
  // The program's resumable build is of a transformation this Chronolog does not run.
  'wasi:wasm_continuation_program_identity': unavailable('This program was made for an earlier version of the OS, so it was not started.', 'Update the OS if the program came with it. Otherwise build or install the program again.'),
  // Chronolog's compile budget: one function's locals times its blocks would take the engine too long to compile.
  'wasi:module_too_complex': denied('This program is too complex to compile safely here (a function in it has too many local variables and blocks), so it was not started.',
    'Rebuild it with optimizations (-O2, or wasm-opt --coalesce-locals), or use an up-to-date build.'),
  'vm:module_rejected': denied('This program uses something the OS cannot run safely, so it was not started.', 'Use another program.'),
  PYPI_NATIVE_EXTENSION: denied('This Python package has compiled code built for another system, not for this OS.', BUILD_HERE),
  PYPI_NOT_PURE: denied('This Python package is not pure Python, so it cannot be added this way.', BUILD_HERE),
  PYPI_PACKAGE_UNKNOWN: missing('PyPI has no package with that name.', 'Check its name.'),
  PYPI_VERSION_MISSING: missing('No version of this Python package fits what was asked for.', 'Ask for another version, or leave the version out.'),
  RUNTIME_TOO_OLD: unavailable('This page runs an older version that cannot start this package.', 'Update the page, then add the package again.'),
  SUDO_REQUEST_UNKNOWN: missing('There is no such request for root.', 'Run the command again to ask for approval.'),
  PYPI_PURE_WHEEL_MISSING: missing('No pure-Python version of this package is published.', BUILD_HERE),

  // Not found
  'os:unknown_command': missing('There is no such command.', 'Type help to see the commands.'),
  'os:unknown_package': missing('That package is not installed.', 'Check its name, or install it.'),
  'proc:unknown_package': missing('That package is not installed.', 'Check its name, or install it.'),
  'proc:unknown_pid': missing('That program is no longer running.', 'Start it again.'),
  'proc:unknown_parent': missing('The program this one came from is gone.', 'Start it again.'),
  'proc:unknown_checkpoint': missing('That saved point no longer exists.', 'Pick another point on the timeline.'),
  'proc:not_spawned': missing('That program has not started yet.', 'Wait a moment and try again.'),
  'proc:no_descriptor': missing('This program has no runnable build here.', 'Use another program.'),
  'os:no_descriptor': missing('This command has no runnable build here.', 'Use another command.'),
  'os:not_a_terminal_program': invalid('This is not a terminal program.', 'Run it as an ordinary command.'),
  'os:wants_rows': invalid('This program asks again and again for data from another part of this page.', 'Let it ask for all it needs at once.'),
  'os:shown_too_large': invalid('This program was given more data from another part of this page than it can take.', 'Ask for fewer or smaller rows.'),
  'os:invalid_want': invalid('This program asked for data in a way that is not understood.', 'Check what the program asks for.'),
  'os:lacks_packages': invalid('This program installs something else each time it runs.', 'Install one package at a time with pkg add.'),
  'os:invalid_brings': internal('The app sent a list of packages in a way that is not understood.'),
  'os:needs_terminal': invalid('This program asks for input.', 'Run it in a terminal, or give it its input.'),
  'os:uninitialized': unavailable('This OS is still starting.', 'Wait a moment and try again.'),
  OS_NOT_BOUND: unavailable('This OS is still starting.', 'Wait a moment and try again.'),
  'vfs:not_found': missing('No such file or folder.', 'Check the path with ls.'),
  'vfs:parent_not_dir': invalid('Part of that path is a file, not a folder.', 'Check the path with ls.'),
  'vfs:path_is_dir': invalid('That is a folder, not a file.', 'Pick a file inside it.'),
  'vfs:path_is_file': invalid('That is a file, not a folder.', 'Pick its folder instead.'),
  'vfs:destination_exists': conflict('Something with that name already exists.', 'Pick another name, or remove it first.'),
  'vfs:destination_not_empty': conflict('That folder is not empty.', 'Empty it first.'),
  'vfs:cycle_detected': invalid('A folder cannot be moved into itself.', 'Pick another destination.'),
  'vfs:ref_unreadable': unavailable('This file’s contents are not available yet.', 'Wait until another device that has it is online, then try again.'),
  PROC_NOT_FOUND: missing('That program is no longer running.', 'Start it again.'),
  REGISTRY_PACKAGE_NOT_FOUND: missing('No package with that name is published.', 'Check its name.'),
  REGISTRY_PACKAGE_REVOKED: denied('This package was withdrawn by its publisher.', 'Use another version or package.'),
  ENV_PACKAGE_NOT_FOUND: missing('A package in this setup is not published.', 'Check its name.'),
  ENV_PACKAGE_REVOKED: denied('A package in this setup was withdrawn by its publisher.', 'Use another version.'),
  CONTENT_UNAVAILABLE: unavailable('This content is not available yet.', 'Keep the page open; it loads when a device that has it comes online.'),
  CAS_MISSING_NODE: unavailable('Part of this content is not available yet.', 'Keep the page open; it loads when a device that has it comes online.'),
  MISSING_DEPENDENCY: unavailable('Something this step needs has not arrived yet.', 'Keep the page open; it continues when it arrives.'),
  DERIVATION_PENDING: unavailable('This is still being worked out.', 'Wait a moment.'),
  'chronolog:unavailable': unavailable('A service this program asked for is not available here.', 'Try again later, or on another device.'),

  // Changed underneath you
  'os:stale_package': conflict('This package changed while you were installing it.', 'Run the command again.'),
  'os:stale_environment': conflict('The OS setup changed while you were changing it.', 'Run the command again.'),
  'os:not_settled': conflict('An earlier change is still being confirmed.', 'Wait a moment and try again.'),
  'os:exec_unstarted': internal('The app did not ask for this program to be started.'),
  'proc:continuation_fenced': conflict('Someone else moved this program on first.', 'Look at its current state; your input was not used.'),
  'proc:prompt_changed': conflict('The program did not show the expected prompt.', 'Check the terminal before continuing.'),
  'proc:file_changed': conflict('The file changed while you were editing.', 'Keep your draft and compare it with the current file.'),
  'proc:wrong_tree': conflict('The program belongs to another process tree.', 'Open the program from its current window or check its full process ID.'),
  'proc:invalid_address': conflict('That process address is not valid.', 'Check the process list and try again.'),
  'proc:effect_boundary': conflict('This step needs an external action or file save before continuing.', 'Publish or confirm the pending action first.'),
  'proc:preview_refused': conflict('That preview could not be applied to the current program state.', 'Check the latest screen and try again.'),
  'proc:state_moved': conflict('The program changed before your input arrived.', 'Check the latest screen before trying again.'),
  'proc:stale': conflict('The program moved on before this step arrived.', 'Check the latest state and try again.'),
  'proc:interrupted': conflict('Stopped before finishing the step.', 'Run the command again when you are ready.'),
  'proc:not_executable': missing('That package holds no program that can be started.', 'Check its name, or look for another with pkg search.'),
  'proc:not_found': unavailable('That program could not be found.', 'Check the process list or start it again.'),
  'proc:invalid_process_expectation': internal('The app sent an invalid check for the current program.'),
  'vfs:invalid_read_set': internal('The app sent an invalid list of files to check.'),
  'proc:state_diverged': conflict('This program’s state changed on another device.', 'Look at its current state and try again.'),
  'proc:terminated': conflict('That program has already ended.', 'Start it again.'),
  'proc:already_terminated': conflict('That program has already ended.', 'Start it again.'),
  'proc:already_spawned': conflict('That program is already running.', 'Switch to its window.'),
  'proc:pid_exists': conflict('A program with that name is already running.', 'Pick another name, or stop it first.'),
  'proc:not_running': conflict('That program is not running.', 'Start it again.'),
  'proc:input_moved': conflict('The program received other input first.', 'Check the terminal before typing again.'),
  'proc:invalid_input_position': invalid('The terminal sent an invalid input position.', 'Reopen the terminal and try again.'),
  'proc:input_pending': conflict('This program waits for input, and there is none for it now.', 'Look at its current state, then type.'),
  'proc:http_pending': conflict('This program is waiting for a network answer.', 'Wait for it, or press Ctrl-C to stop it.'),
  'proc:deadline_not_due': conflict('This program is still waiting for its timer.', 'Wait a moment.'),
  'proc:clock_regression': conflict('This device’s clock is behind the page’s.', 'Check your device’s clock, then try again.'),
  'vfs:version_conflict': conflict('Someone else changed this file at the same moment.', 'Open it again to see their change, then redo yours.'),
  'vfs:stale_read': conflict('This file changed since you opened it.', 'Open it again to see the change, then redo yours.'),
  'vfs:unsupported_draft_write': conflict('That draft cannot safely save this kind of drive change.', 'Apply the change directly instead of through a staged draft.'),
  'vfs:conflict_not_found': conflict('That conflict was already resolved.', 'Reload the file.'),
  'vfs:ref_size_mismatch': conflict('This file does not match its recorded size.', RETRY),
  'sql:row_modified': conflict('Someone else changed this row at the same moment.', 'Look at the current row and redo your change.'),
  'sql:row_missing': conflict('That row no longer exists.', 'Reload and try again.'),
  'sql:row_already_exists': conflict('That row already exists.', 'Change the existing row instead.'),
  'sql:precondition_failed': conflict('The database changed since you looked.', 'Reload and try again.'),
  'sql:conflict_not_found': conflict('That conflict was already resolved.', 'Reload.'),
  'sql:constraint_unique': conflict('That value is already used.', 'Pick another value.'),
  'sql:constraint_not_null': invalid('A required value is missing.', 'Fill it in and try again.'),
  'sql:constraint_fk': invalid('This refers to a row that does not exist.', 'Create that row first.'),
  'sql:constraint_check': invalid('This value is not allowed here.', 'Check the value and try again.'),
  PREVIEW_FILE_CHANGED: conflict('The file changed while it was being shown.', 'Open it again.'),
  OS_DRIVE_FILE_CHANGED: conflict('The file changed while it was being read.', 'Open it again.'),
  OS_BUILD_FILE_CHANGED: conflict('A source file changed during the build.', 'Run the build again.'),
  OS_VFS_ALREADY_BOUND: conflict('This page already has a drive.', RELOAD),
  REGISTRY_VERSION_CONFLICT: conflict('That version is already published.', 'Publish a new version number.'),
  ENV_APPLY_CONFLICT: conflict('The OS setup changed while you were changing it.', 'Try again.'),
  CORE_GRAPH_CHANGED: conflict('The OS image changed during the update.', 'Try the update again.'),
  'wm:gui_stale': conflict('Someone moved this app on first.', 'Look at its current state; your input was not used.'),
  'journal:directory_changed': conflict('Someone changed directories.', 'Check the prompt and run the command again.'),

  // Network
  'http:invalid_receipt': network('The network answer could not be checked.', RETRY),
  'http:body_mismatch': network('The download did not match what was recorded.', RETRY),
  HTTP_BODY_MISMATCH: network('The download did not match what was recorded.', RETRY),
  HTTP_NO_RESPONSE: network('The site did not answer.', RETRY),
  HTTP_REFUSED: network('The network answer could not be delivered to the program.', RETRY),
  IMPORT_HTTP: network('The file could not be downloaded.', RETRY),
  PYPI_WHEEL_SHA256_MISMATCH: network('The downloaded package did not match its published checksum, so it was not installed.', RETRY),
  NPM_INTEGRITY_MISMATCH: network('The downloaded npm package did not match its checksum, so it was not installed.', RETRY),
  OCI_DIGEST_MISMATCH: network('The downloaded image did not match its checksum.', RETRY),

  // The request itself
  'os:invalid_command': invalid('That command line is not valid.'),
  'os:invalid_input': invalid('That command is not valid.'),
  'os:invalid_exec': invalid('That program could not be started with these settings.'),
  'os:invalid_job': invalid('That terminal program could not be started.'),
  'os:invalid_pid': invalid('That program name is not valid.', 'Use letters, digits, dots, dashes or underscores.'),
  'os:invalid_tty': invalid('The terminal size is not valid.', 'Resize the window and try again.'),
  'os:invalid_permissions': invalid('Those permissions are not valid.'),
  'os:invalid_package_name': invalid('That package name is not valid.', 'Use letters, digits, dots, dashes or underscores.'),
  'os:invalid_package_ref': invalid('That package reference is not valid.'),
  'os:invalid_required_by': invalid('The record of what needs a package is not valid.'),
  'os:invalid_package_write': invalid('That package cannot be installed this way.'),
  'os:invalid_writes': invalid('This command asked to change things it may not change.'),
  'os:invalid_environment': invalid('That OS setup is not valid.'),
  'os:invalid_policy': invalid('That setting is not valid.'),
  'os:invalid_seed_path': invalid('That starting file path is not valid.'),
  'os:invalid_migration': invalid('That OS change is not valid.'),
  'os:install_rejected': denied('Installing that package was refused.', 'Check your permissions and the package bytes, then try again.'),
  SESSION_TOPIC_NOT_QUERYABLE: unavailable('That workspace topic is not ready to read yet.', RETRY),
  UNKNOWN_TOPIC: unavailable('That workspace topic does not exist yet.', RETRY),
  OS_NAME_INVALID: invalid('That name is not valid.', 'Use letters, digits, dots, dashes or underscores.'),
  IMAGE_CACHE_CORRUPT: internal('The local OS image cache file was damaged and will be rebuilt automatically.'),
  IMAGE_CACHE_KEY_INVALID: internal('The local OS image cache key is not valid.'),
  WIZER_CATALOG_INVALID: internal('The pre-initialized program catalog is damaged or invalid.'),
  'proc:invalid_pid': invalid('That program name is not valid.'),
  'proc:invalid_tty': invalid('The terminal size is not valid.', 'Resize the window and try again.'),
  'proc:invalid_permissions': invalid('Those permissions are not valid.'),
  'proc:invalid_budget': invalid('The process limits are invalid.', 'Use positive whole numbers for maxQuanta and leaseMs, and zero or more whole milliseconds for relayHandOffMs.'),
  'proc:invalid_fuel': invalid('That limit is not valid.'),
  'proc:invalid_deadline': invalid('That timer is not valid.'),
  'proc:invalid_receipt': invalid('That network answer is not valid.'),
  // A program asked to start a child process with arguments the process tree does not accept
  'proc:invalid_spawn': invalid('This program tried to start another program in a way the OS does not allow.', 'Check the command and try again.'),
  // A step that gave up to wait on a pipe between processes and did not come back as it was
  'proc:invalid_rewind': internal('A program waiting on another program’s output came back in a state the OS did not expect.'),
  // Only the process's owner or an administrator may change who may use it
  'proc:permissions_denied': denied('Only the person who started this program, or an admin, can change who may use it.', 'Ask them.'),
  // A job's tree ran out of process IDs (copying a process takes one)
  'proc:pid_exhausted': t('limit-size', 'This program has made too many copies of itself to make another.', 'End some of its processes, or start it again.'),
  'proc:unknown_action': invalid('This program does not understand that request.'),
  'proc:checkpoint_required': invalid('Pick a saved point first.'),
  'proc:continuation_fence_required': invalid('Pick a saved point first.'),
  'vfs:invalid_path': invalid('That path is not valid.', 'Use a path like /mnt/shared/notes.txt.'),
  'vfs:invalid_input': invalid('That file operation is not valid.'),
  'vfs:invalid_mode': invalid('That file mode is not valid.'),
  'vfs:invalid_offset': invalid('That file position is not valid.'),
  'vfs:invalid_time': invalid('That file time is not valid.'),
  'vfs:invalid_size': invalid('That file size is not valid.'),
  'vfs:rejected': denied('The drive refused this change.'),
  'sql:invalid_statement': invalid('That SQL statement is not valid.', 'Check its syntax.'),
  'sql:error': invalid('The database could not run that statement.', 'Check the statement and the table names.'),
  'sql:rejected': denied('The database refused this change.'),
  'chronolog:invalid_request': invalid('This program sent the OS a request it does not understand.', 'Update the program.'),
  'chronolog:unknown_call': invalid('This program asked the OS for something it does not offer.', 'Update the program.'),
  'kernel:interrupted': t('conflict', 'Stopped. The notebook keeps its state from before this cell.', 'Run the cell again when you are ready.'),
  'kernel:exited': unavailable('The Python kernel stopped. It keeps its state from before the cell.', 'Run the cell again, or restart the kernel.'),
  'kernel:missing': unavailable('The Python kernel is gone.', 'Restart the kernel.'),
  'kernel:long_reply': t('limit-size', 'This cell ran, but what it printed is too long to show here.', 'Print less, or save it to a file.'),
  'kernel:no_reply': unavailable('The Python kernel did not answer.', 'Restart the kernel.'),
  'kernel:start': unavailable('The Python kernel did not start.', 'Restart the kernel.'),
  'kernel:fork': unavailable('The notebook could not be copied.', RETRY),
  'kernel:end': unavailable("This comparison's kernel could not be ended. It keeps waiting without using anything, and the notebook ends it when you close the window or open the notebook again.",
    'Close the notebook to try again.'),
  'kernel:stale': conflict('Someone else ran a cell first.', 'Look at the new result, then run yours again.'),
  'kernel:refused': denied('The notebook refused this run.'),
  'kernel:not_kept': conflict('This cell ran, but its result was not kept. The notebook is as it was before the cell.', 'Run the cell again.'),
  'kernel:kernel_refused': invalid('The Python kernel refused this request.', 'Restart the kernel.'),
  'kernel:http': unavailable('This cell waits for the network, and this notebook cannot wait for it.', 'Run it from a terminal instead.'),
  'kernel:no_program': unavailable('This Desktop has no Python kernel.', 'Use a terminal with python3.'),
  'kernel:invalid_request': invalid('That notebook request is not valid.'),
  'kernel:invalid_intent': invalid('That notebook request is not valid.'),
  'kernel:invalid_pid': invalid('That kernel name is not valid.'),
  'kernel:invalid_budget': invalid('That kernel quantum limit is not valid.', 'Pass a positive integer for maxQuanta.'),
  'kernel:template_dirty': conflict('That kernel template is not a clean ready process for this program.', 'Start a fresh kernel instead.'),
  'kernel:invalid_reply': internal('The Python kernel sent an answer the notebook cannot read.'),
  PYPI_GRAPH_LIMIT: invalid('This Python package needs too many others.', 'Add the packages you use one at a time.'),
  PYPI_MARKER_INVALID: invalid('A Python package states its requirements in a way that could not be read.', 'Try another version of it.'),
  PYPI_REQUIREMENT_UNSUPPORTED: invalid('This kind of Python requirement is not supported.', 'Name a package and its version, like rich>=13.'),
  PYPI_SPECIFIER_INVALID: invalid('That version range is not valid.', 'Write it like rich>=13,<15.'),
  PYPI_EXACT_VERSION_REQUIRED: invalid('Name an exact version, like pip install requests==2.32.3.'),
  PYPI_INVALID_URL: invalid('That package address is not valid.'),
  NPM_INVALID_NAME: invalid('That npm package name is not valid.'),
  NPM_VERSION_MISSING: missing('That npm package version does not exist.', 'Check the version.'),
  NPM_VERSION_REQUIRED: invalid('Name a version for this npm package.'),
  NPM_INVALID_RANGE: invalid('That npm version range is not valid.'),
  RUNTIME_UNSUPPORTED: denied('This program is built for a system this OS does not run.', 'Use a wasm32-wasi build.'),
  UNSUPPORTED_REDUCER_RUNTIME: denied('This program is built for a system this OS does not run.', 'Use a supported build.'),
  ZK_PROOF_INVALID: t('denied', 'A proof did not check out, so its result was not trusted.', 'Nothing to do; the result is checked another way.'),
  'wasi:trapped': internal('The program crashed.'),
  'wasi:deadlock': invalid('Every program of this command waited for another one, so it could not go on and was stopped.', 'A named pipe needs a program at each end: start one of them with &.'),
  // A sliced job's step trapped outside the runner's own checks
  'wasi:wasm_continuation_guest_trap': internal('The program crashed.'),
  // A sliced job's step failed for a reason the runner did not name
  'wasi:run_failed': internal('The program stopped with an error the OS could not describe.'),
  // A sliced job started a command that has no build that can pause, so it cannot run as a process
  'wasi:command_not_stoppable': unavailable('This program cannot be started from a running job here.', 'Run it directly in a terminal instead.'),
  'wasi:trap': internal('The program crashed.'),
  'wasi:quantum_failed': internal('The program stopped unexpectedly.'),
  'proc:invalid_staged_write': denied('This program tried to change something it may not change.', 'Run it in a local terminal.'),
  TIME_TRAVEL_UNAVAILABLE: unavailable('Going back in time is not available on this version.', 'Update the page, then try again.'),
  TIME_TRAVEL_UNKNOWN_FACT: missing('That moment is not in the history this device can reach.', 'Pick another point on the timeline.'),
  TIME_TRAVEL_RELEASED: conflict('That view of the past was closed.', 'Open the timeline again.'),
  RESTORE_CONFLICT: conflict('Some of these files changed since that moment.', 'Restore to a new name, or choose to replace them.'),
  RESTORE_NOT_FOUND: missing('That file or folder did not exist at that moment.', 'Pick another point on the timeline.'),
  RESTORE_INVALID_PATH: invalid('Choose a file or folder to restore.', 'Pick one in the file list.'),
  RESTORE_UNREADABLE: unavailable('That old version is not available on this device.', 'Keep the page open; it loads when a device that has it comes online.'),
  RESTORE_TOO_LARGE: t('limit-size', 'That is too much to restore at once.', 'Restore one folder or file at a time.'),
  SANDBOX_OPERATION_UNAVAILABLE: unavailable('The session has no operation index.', 'Inspect the original live session before retrying this write.'),
  SANDBOX_INVALID_LEASE: invalid('An edit lease contains invalid JSON.', 'Inspect the named file in /shared/.leases with its owner before editing.'),
  SANDBOX_INVALID_PATH: invalid('That file path is not valid.', 'Use an absolute path like /mnt/work/file.txt or /work/file.txt without .. segments.'),
  SANDBOX_FILE_NOT_FOUND: missing('That file does not exist in the sandbox.', 'Check the path with ls or list_files.'),
  SANDBOX_EDIT_NOT_FOUND: conflict('The text to replace was not found in that file.', 'Read the file again and check the exact text before editing.'),
  SANDBOX_EDIT_AMBIGUOUS: conflict('That text appears more than once in the file.', 'Include more surrounding lines to make the match unique, or pass replaceAll: true.'),
  SANDBOX_PATCH_FAILED: conflict('That patch did not match the current file contents.', 'Read the file again and regenerate the patch against the latest version.'),
  SANDBOX_WRITE_REFUSED: denied('The sandbox drive refused that write.', 'Check file permissions or concurrent edits, then try again.'),
  SANDBOX_SQL_UNBOUND: unavailable('This sandbox does not have a SQL database topic bound yet.', 'Bind the db topic or enable it in chronolog.env.json.'),
  SANDBOX_NO_KERNEL_PROGRAM: unavailable('This sandbox has no Python kernel program bound on the process tree.', 'Pass descriptorRef or bind a CPython job descriptor on the procs topic.'),
  SANDBOX_UNKNOWN_PRESET: invalid('That sandbox environment preset is not recognized.', 'Use one of: minimal, web, python, data, systems, coding, full.'),
  HOST_FAULT: unavailable('This device failed while running the step. Nothing was recorded.', RETRY),
  AUTHORITY_UNAUTHORIZED: denied('You do not have permission to make this change here.', 'Open a local terminal to work on your own copy, or ask the owner or an admin of this page.'),
  GUEST_RATE_LIMITED: unavailable('Too many shared writes in a short time.', 'Wait a moment and try again, or use a local terminal.'),
  LOG_OWNER_UNREACHABLE: network('The workspace worker did not answer in time.', 'Reload the page and try again.'),
  LOG_OWNER_CLOSED: unavailable('The workspace connection closed.', 'Reload the page to reconnect.'),
  FOLD_INTERRUPTED: unavailable('Catching up was interrupted.', 'It continues by itself.'),
  // A `host-fault` that is no closing connection: the page stands still at one command until an update
  // can finish it or somebody takes it back (stopped.ts names the command and who may)
  ...STOP_MESSAGES,
  OS_TAKE_BACK_UNCONFIRMED: invalid('Taking back a command cannot be undone, so it has to be confirmed.', 'Confirm it to go on.'),
  OS_RECEIPT_MISMATCH: conflict('The command result did not match the expected receipt or approval.', 'Check the run status and try again.'),
  HTTP_SECRET_ELSEWHERE: denied('That secret is not allowed for this site.', 'Approve the secret for this site before sending the request.'),
  HTTP_OWNER_REQUIRED: denied('Only the device that started this request can answer it.', 'Run the request from your own device or wait for its owner.'),
  HTTP_INVALID: invalid('The network request is not valid.', 'Check the URL, method, headers, and payload size.'),
  NETWORK_ACCESS_INVALID: invalid('That network access rule is not valid.', 'Use ask, any, or a list of sites like npm, github, or https://example.com.'),
  NETWORK_REFUSED: denied('The OS refused to update its network access policy.', ASK_OWNER),
  NETWORK_OWNER_REQUIRED: denied('A signed-in device identity is required to serve network requests.', 'Sign in or pass an explicit owner identity.'),
  NETWORK_COMMAND_REQUIRED: invalid('Pass either cmd or argv to run an online command.', 'Specify one command to run.'),
  NETWORK_RUN_LOST: conflict('The running online command is no longer present in the process tree.', 'Start the command again.'),
  DEVICE_STORE_MISSING: unavailable('This device does not provide IndexedDB storage.', 'Pass an in-memory store or use a browser profile with IndexedDB enabled.'),
  DEVICE_STORE_FAILED: unavailable('Reading or writing local device storage failed.', RETRY),
  DRIVE_WATCH_MINE_REQUIRED: invalid('A drive watch needs a predicate selecting which processes belong to this device.', 'Pass a `mine` callback to createDriveWatch.'),
  DRIVE_WAKE_REFUSED: conflict('The process could not be woken for a drive change.', 'The watch will retry if the process is still waiting.'),
  LIVE_PROCESS_ENDED: conflict('The live process has ended.', 'Start a new live session to continue.'),
  LIVE_PROCESS_NOT_OPEN: unavailable('No live process is currently open on this topic.', 'Open a live process first.'),
  LIVE_PROCESS_PROTOCOL: internal('The live process produced an invalid protocol frame.'),
  LIVE_PROCESS_GONE: missing('The live process is no longer present.', 'Start a new live process.'),
  RUN_RECORD_UNKNOWN_ENTRY: missing('That run entry was not found in the log.', 'Check the operation or fact ID and try again.'),
  RUN_RECORD_AMBIGUOUS: conflict('Multiple runs matched that entry.', 'Pass the exact intent or operation ID.'),
  RUN_BUNDLE_INVALID: invalid('That exported run bundle is invalid or corrupted.', 'Export the run again from a synced session.'),
  RUN_UNKNOWN: missing('No recorded run matched that operation ID.', 'Check the operation ID or sync the log first.'),
  CONTINUATION_FILE_INVALID: invalid('The precompiled job continuation file is invalid.', 'Rebuild or re-fetch the OS image artifacts.'),
  'db:no_database': unavailable('No SQL database is bound for this OS.', 'Bind the db topic first.'),
  'output:invalid': invalid('That notebook output record is not valid.'),
  'output:mismatch': conflict('The notebook output file digest did not match what the run recorded.'),
  // A private domain's fold waiting for an older epoch key another member shares (Chronolog's
  // `key-missing` interruption): a wait, never an error.
  CONTENT_KEY_MISSING: KEY_WAIT,
  CONTENT_READER_REQUIRED: KEY_WAIT,
  // Building a package from its recipe (pkg build)
  PKG_BUILD_DOWNLOAD: network('A file this package is built from could not be downloaded.', 'Allow the address when the page asks, or try again later.'),
  PKG_BUILD_EVALUATION: invalid('The recipe of this package could not be read.', 'Check the name with nix eval, or the default.nix of your directory.'),
  PKG_BUILD_FAILED: invalid('The package was not built.', 'Look at the end of its log.'),
  PKG_BUILD_IMPOSSIBLE: unavailable('Building this package takes a tool that this OS does not have.', 'Look for a finished one with pkg search.'),
  PKG_BUILD_PHONE: t('limit-memory', 'A phone has too little memory to build a package.', 'Build it on a computer. The package is here too once it is installed.'),
  PKG_BUILD_NEEDS_NIX: missing('Building a package takes the package nix.', 'Run pkg add nix first.'),
  PKG_BUILD_SOURCE_INVALID: invalid('That is no package, directory or address to build from.', 'Give a name of nixpkgs, a directory on /mnt or an https address of a tarball.'),
  PKG_BUILD_STOPPED: unavailable('The build was stopped.', 'Start it again if you still want the package.'),
} as Record<string, FailureEntry>))

/**
 * Families: codes that only builders, publishers or the OS's own setup meet. Each family still
 * says what happened in plain words; the code stays in the details line.
 */
export const ERROR_FAMILIES = Object.freeze(([
  ['os:wasi:', null], // the topic's prefix on a WASI runner code: read the code after it
  ['wasi:', internal('A program stopped unexpectedly.')],
  ['vm:', internal('A step of this page failed to run.')],
  ['proc:live_', unavailable('The live process could not perform that action.')],
  ['proc:seat_', conflict('Could not update seats for the live process.')],
  ['proc:', invalid('The process could not be changed.')],
  ['vfs:', invalid('The drive could not make this change.')],
  ['sql:', invalid('The database could not make this change.')],
  ['db:', unavailable('The database could not complete that request.')],
  ['http:', network('The network request failed.')],
  ['derive:', internal('A view of this page could not be computed.')],
  ['chronolog:', invalid('This program asked the OS for something it could not do.', 'Update the program.')],
  ['os:', invalid('The OS refused this command.')],
  ['sudo:', denied('The root-approval vote could not complete that action.')],
  ['requests:', invalid('The request could not be processed.')],
  ['mail:mailbox_full', conflict('This mailbox is full of unread mail.', 'Ask its owner to read it and run: chronolog mail mark-read')],
  ['mail:store_full', conflict('There is no room for more mail: too much of it is unread.', 'Ask the people here to read theirs and run: chronolog mail mark-read')],
  ['mail:', invalid('The mail command could not be processed.')],
  ['output:', invalid('The command output could not be verified.')],
  ['kernel:', unavailable('The Python kernel could not do this.', 'Restart the kernel.')],
  ['template:', unavailable('The pre-booted process template could not be used.', 'Start a fresh process instead.')],
  ['wm:', conflict('The window could not be changed.')],
  ['journal:', conflict('The terminal changed at the same moment.')],
  ['ATOMIC_FACT_', conflict('This change was undone because another part of it failed.', 'See the first error above.')],
  ['ENV_', invalid('This OS setup could not be applied.', ASK_OWNER)],
  ['CORE_', unavailable('The OS image could not be loaded.', RELOAD)],
  ['OS_BUILD_', invalid('The build could not run.', 'Check the build files and try again.')],
  ['OS_', unavailable('The OS could not be set up here.', RELOAD)],
  ['PROC_TREE_', unavailable('The process list could not be set up here.', RELOAD)],
  ['WASM_ADMIT_', invalid('This WebAssembly program could not be admitted by the OS.', 'Check its imports and WASI target, then rebuild it.')],
  ['WASM_CONTINUATION_', unavailable('This program could not be paused or resumed here.', RETRY)],
  ['REGISTRY_', invalid('The package registry could not do this.', 'Check the package name and version.')],
  ['RELEASE_', invalid('The package release is not valid.')],
  ['HTTP_', network('The network request failed.')],
  ['IMPORT_', network('The file could not be downloaded.')],
  ['PYPI_', invalid('pip could not install this package.', 'Check its name and version.')],
  ['NPM_', invalid('npm could not install this package.', 'Check its name and version.')],
  ['OCI_', invalid('The program image could not be loaded.')],
  ['PYTHON_', unavailable('The Python image could not be loaded.', RELOAD)],
  ['CPYTHON_', unavailable('The Python image could not be loaded.', RELOAD)],
  ['SYMPY_', unavailable('The Python image could not be loaded.', RELOAD)],
  ['CLANG_IMAGE_', unavailable('The C compiler could not be loaded.', RELOAD)],
  ['NODE_IMAGE_', unavailable('The Node.js image could not be loaded.', RELOAD)],
  ['BUN_IMAGE_', unavailable('The Bun image could not be loaded.', RELOAD)],
  ['RUST_IMAGE_', unavailable('The Rust image could not be loaded.', RELOAD)],
  ['PREINSTALLED_', unavailable('The OS’s built-in commands could not be loaded.', RELOAD)],
  ['JOBS_', unavailable('The OS’s terminal programs could not be loaded.', RELOAD)],
  ['NETWORK_', network('The network policy or request failed.')],
  ['DEVICE_STORE_', unavailable('Local device storage is unavailable.', RETRY)],
  ['DRIVE_WATCH_', unavailable('The drive watcher could not run.', RETRY)],
  ['DRIVE_WAKE_', conflict('The waiting process could not be woken.')],
  ['LIVE_PROCESS_', unavailable('The live process session could not continue.', RETRY)],
  ['RUN_RECORD_', invalid('The run record could not be read.')],
  ['RUN_BUNDLE_', invalid('The run bundle is invalid.')],
  ['AUTOPORT_', unavailable('The nixpkgs converter could not complete that step.')],
  ['NIXPKGS_', unavailable('Could not resolve that nixpkgs package.')],
  ['CONTINUATION_', invalid('The program continuation artifact is invalid.')],
  ['PREVIEW_', unavailable('This preview could not be shown.', RETRY)],
  ['ZIP_', invalid('This archive could not be read.', 'Check that it is a valid .zip or wheel file.')],
  ['ZK_', unavailable('A proof could not be made or checked here.', 'The result still runs and is checked another way.')],
  ['WIZER_', internal('A prepared program snapshot could not be made.')],
  ['WASI_', internal('A program could not be prepared.')],
  ['NIX_CATALOGUE_', unavailable('The package catalogue could not be read.', 'Check your connection, then try again.')],
  ['NIX_', unavailable('The package builder is not available here.', 'Run it from a Chronolog OS checkout.')],
  ['BUILDER_', denied('Publishing a build needs a signed-in builder.', 'Sign in, then try again.')],
  ['SETTLE_', internal('A wait was set up wrongly.')],
  ['TIME_TRAVEL', unavailable('Going back in time did not work here.', 'Pick another point on the timeline.')],
  ['RESTORE_', conflict('The restore did not finish.', 'Try again.')],
  ['SANDBOX_', invalid('The sandbox could not complete that operation.', 'Check the arguments and try again.')],
  ['UNSUPPORTED_', denied('This is not supported here.', 'Use a supported build.')],
] as [prefix: string, entry: FailureEntry][]))

// A code: `UPPER_SNAKE` (with an optional `_<digits>` tail) or `ns:snake[:snake]`.
const CODE_RE = /(?<![A-Za-z0-9_])(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|(?:os:wasi|proc:wasi|os|wasi|vm|proc|vfs|sql|db|http|derive|chronolog|kernel|template|wm|journal|sudo|requests|mail|output):[a-z][a-z0-9_]*)(?![A-Za-z0-9_])/gu

function lookup(code: string): { entry: FailureEntry, exact: boolean } | null {
  const entry = Object.hasOwn(ERROR_MESSAGES, code) ? ERROR_MESSAGES[code] : undefined
  if (entry) return { entry, exact: true }
  if (code.startsWith('os:wasi:')) return lookup(code.slice(3))
  if (code.startsWith('proc:wasi:')) return lookup(code.slice(5))
  for (const [prefix, entry] of ERROR_FAMILIES) if (entry && code.startsWith(prefix)) return { entry, exact: false }
  return null
}

/** The codes in a failure string, in order: `OS_EXEC_REFUSED:proc:compute_denied` -> both. */
export function failureCodes(text: unknown): string[] {
  const raw = typeof text === 'string' ? text : text instanceof Error ? text.message : ''
  return [...raw.matchAll(CODE_RE)].map(m => m[0])
}

/**
 * What `explainFailure` reads of an outcome, a refusal, a run result, a fold interruption or an
 * Error; a code string is read as it is.
 */
export interface FailureLike {
  code?: string
  rejectionCode?: string
  rejection?: string
  reason?: string
  error?: string
  message?: string
  status?: number
  exitCode?: number
  stderr?: string
  stopped?: FailureExplanation // what a stopped page says of itself (stopped.ts)
}

function reasonText(failure: unknown) {
  if (failure == null) return ''
  if (typeof failure === 'string') return failure
  if (typeof failure === 'number' || typeof failure === 'boolean' || typeof failure === 'bigint' || typeof failure === 'symbol') return String(failure)
  if (typeof failure !== 'object') return ''
  // A fold interruption (`interruptedFolds`): its reason is structured, not a code
  const { reason, message } = (failure as FailureLike)
  if (reason === 'key-missing') return (typeof message === 'string' ? message + ' ' : '') + 'CONTENT_KEY_MISSING'
  // An operation outcome, a refusal (`{ code }`), a run result (`{ reason }`) or an Error with a
  // code. An Error's message is read only for codes: its text never reaches the title. A module
  // refusal's recorded `rejection` (wasi:module_too_complex:...) says more than its class's code.
  const fields = (failure as FailureLike)
  // A kernel names the process tree's refusal beside its own code
  if (fields.code === 'kernel:refused' && failureCodes(fields.reason).length) return (fields.reason as string)
  for (const key of (['rejectionCode', 'rejection', 'code', 'reason', 'error'] as const)) {
    const value = fields[key]
    if (typeof value === 'string' && failureCodes(value).length) return value
  }
  if (typeof fields.message === 'string') return fields.message
  return ''
}

/**
 * Plain words for a failure: an outcome, a refusal, a run result, an Error, a code string, or a
 * terminal result `{ status, stderr }`. The innermost code with an entry of its own explains it
 * (an outer `OS_EXEC_REFUSED:` says where, the inner `proc:compute_denied` says why); otherwise the
 * first code with a family. `details` is the code text to show small, or null.
 * Returns null when there is nothing to explain (no code, no limit, no known shell line).
 */
export interface FailureExplanation {
  code: string
  codes: string[]
  kind: FailureKind
  title: string
  next: string
  details: string | null
  command?: string | null // The command a limit stopped, when its stderr line names it.
}
export function explainFailure(failure: unknown, { stderr, status }: { stderr?: string, status?: number } = {}): FailureExplanation | null {
  const fields = (failure as FailureLike | null | undefined)
  if (fields?.stopped && fields.code === fields.stopped.code) return fields.stopped
  // A `host-fault` that stays is explained as the stop it is, whatever codes its engine's text names
  const said = typeof failure === 'string' ? failure : fields?.message ?? ''
  if ((fields?.reason === 'host-fault' || said.startsWith('FOLD_INTERRUPTED: host fault')) && !fields?.stopped && fields?.code !== 'OS_RUN_FAULT' &&
      !passesByItself({ reason: 'host-fault', message: said })) {
    const foldStopped = ERROR_MESSAGES.FOLD_STOPPED ?? internal('Fold stopped.')
    return { code: 'FOLD_STOPPED', codes: failureCodes(said), ...foldStopped, details: said.slice(0, 300) }
  }
  const limit = explainLimit({ status: status ?? fields?.status ?? fields?.exitCode, stderr: stderr ?? fields?.stderr })
  if (limit) return limit
  const text = reasonText(failure)
  const codes = failureCodes(text)
  let best: { code: string, entry: FailureEntry, exact: boolean, index: number } | null = null
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!
    const found = lookup(code)
    if (!found) continue
    if (!best || (found.exact && (!best.exact || i > best.index))) best = { code, ...found, index: i }
  }
  if (!best) return null
  const { kind, title, next } = best.entry
  return { code: best.code, codes, kind, title, next, details: text.slice(0, 300) }
}

/**
 * A run's limit, from its exit status or its stderr line: SIGXCPU (status 152 and
 * `sh: <cmd>: CPU time limit exceeded`) or an out-of-memory line. Null otherwise.
 */
export function explainLimit({ status, stderr }: { status?: number, stderr?: string } = {}): FailureExplanation | null {
  const line = String(stderr ?? '')
  const cpu = /(?:^|\n)sh: ([^\n:]+): CPU time limit exceeded/u.exec(line)
  if (cpu || status === CPU_LIMIT_STATUS) {
    const command = cpu?.[1] ?? null
    return { code: 'SIGXCPU', codes: ['SIGXCPU'], kind: 'limit-time', title: TIME_LIMIT.title, next: TIME_LIMIT.next, command,
      details: cpu ? cpu[0].trim() : `exit status ${CPU_LIMIT_STATUS}` }
  }
  const oom = /(?:^|\n)sh: ([^\n:]+): (?:out of memory|memory limit exceeded)/u.exec(line)
  if (oom) return { code: 'ENOMEM', codes: ['ENOMEM'], kind: 'limit-memory', title: MEMORY_LIMIT.title, next: MEMORY_LIMIT.next, command: oom[1], details: oom[0].trim() }
  return null
}

// --- "command not found": real suggestions only --------------------------------------------

/** pip's name normalization (PEP 503). */
export const normalizeDist = (name: string) => String(name).toLowerCase().replace(/[-_.]+/gu, '-')

// Import names that differ from their distribution's. Used only when that distribution is in the
// wheelhouse the caller passes, so a suggestion always names something installable.
const IMPORT_TO_DIST = Object.freeze({
  PIL: 'pillow', sklearn: 'scikit-learn', yaml: 'pyyaml', dateutil: 'python-dateutil', bs4: 'beautifulsoup4',
  cv2: 'opencv-python', skimage: 'scikit-image', attr: 'attrs', google: 'protobuf', jwt: 'pyjwt', serial: 'pyserial',
})

/** The distribution names in a wheelhouse index (`wheelhouse.json`'s `wheels[].file`), normalized. */
export function wheelhouseNames(index?: { wheels?: (string | { name?: string, file?: string })[] } | null) {
  const names = new Set<string>()
  for (const wheel of index?.wheels ?? []) {
    const file = typeof wheel === 'string' ? wheel : wheel?.file
    const name = typeof wheel !== 'string' && typeof wheel?.name === 'string' ? wheel.name : /^([^-]+)-/u.exec(String(file ?? ''))?.[1]
    if (name) names.add(normalizeDist(name))
  }
  return [...names].sort()
}

// Edit distance where swapping two neighbours counts once (pyhton -> python). Names are short.
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++) {
    const row = d[i]
    const prev = d[i - 1]
    const prev2 = d[i - 2]
    if (!row || !prev) continue
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && prev2 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, (prev2[j - 2] ?? 0) + 1)
      row[j] = cost
    }
  }
  return d[a.length]?.[b.length] ?? Math.max(a.length, b.length)
}

/** The command a `sh: <cmd>: command not found` line names, or null. */
export function missingCommand(stderr: unknown) {
  return typeof stderr === 'string' ? /(?:^|\n)sh: ([^\n:]+): command not found/u.exec(stderr)?.[1] ?? null : null
}

/** Clean fallback hint when a missing command matches no known hint, typo, package or wheel. */
export const MISSING_COMMAND_FALLBACK = 'Run help or ls /pkg to see available commands.'

const EDITOR_HINT = Object.freeze({
  requires: ['nano'],
  text: 'Use nano <file> to edit in the terminal, or open File Explorer.',
  run: 'nano',
  fallbackText: 'Open File Explorer to edit files.',
})
const CODE_EDITOR_HINT = Object.freeze({
  requires: ['nano'],
  text: EDITOR_HINT.text,
  fallbackText: EDITOR_HINT.fallbackText,
})
const PKG_MGR_HINT = Object.freeze({ packageManager: true })
const PROC_HINT = Object.freeze({ text: 'Open Process Manager from the dock to inspect running processes.' })
const LS_HINT = Object.freeze({ requires: ['ls'], text: 'Use ls to list files.', run: 'ls' })
const MAN_HINT = Object.freeze({
  text: 'Try <cmd> --help, or run help to list available commands.',
  requires: ['help'],
  run: 'help',
  fallbackText: 'Try <cmd> --help or ls /pkg to see available commands.',
})

/**
 * Semantic UNIX-to-sandbox hints for missing commands (`explainMissingCommand`).
 * Every suggestion is filtered against the caller's installed `commands` list so it never
 * recommends a tool that is not present in this sandbox.
 */
export const COMMON_COMMAND_HINTS = Object.freeze({
  ll: Object.freeze({ requires: ['ls'], text: 'Use ls -la to list all files in long format.', run: 'ls -la' }),
  la: Object.freeze({ requires: ['ls'], text: 'Use ls -a to list all files including hidden ones.', run: 'ls -a' }),
  l: LS_HINT,
  dir: LS_HINT,
  vi: EDITOR_HINT,
  vim: EDITOR_HINT,
  nvim: EDITOR_HINT,
  emacs: EDITOR_HINT,
  code: CODE_EDITOR_HINT,
  apt: PKG_MGR_HINT,
  'apt-get': PKG_MGR_HINT,
  brew: PKG_MGR_HINT,
  dnf: PKG_MGR_HINT,
  yum: PKG_MGR_HINT,
  apk: PKG_MGR_HINT,
  pacman: PKG_MGR_HINT,
  ps: PROC_HINT,
  top: PROC_HINT,
  htop: PROC_HINT,
  sudo: Object.freeze({ text: 'Use sudo only when requesting an approved root command on a log with sudo voting enabled; ordinary sandbox commands run without sudo.' }),
  su: Object.freeze({ text: 'Commands already run in your sandbox without root — run the command without su.' }),
  man: MAN_HINT,
  info: MAN_HINT,
})

export type Suggestion = { kind: 'hint' | 'typo' | 'pkg' | 'pip', text: string, run?: string }
export type CommandHint = Readonly<{ packageManager?: boolean, requires?: string[], text?: string, run?: string, fallbackText?: string }>
function resolveCommandHint(command: string, installed: Set<string>): Suggestion | null {
  const spec = Object.hasOwn(COMMON_COMMAND_HINTS, command) ? (COMMON_COMMAND_HINTS as Record<string, CommandHint>)[command] : undefined
  if (!spec) return null
  if (spec.packageManager) {
    const tools: string[] = []
    if (installed.has('npm')) tools.push('npm install <pkg>')
    if (installed.has('pip') || installed.has('pip3')) tools.push('pip install <pkg>')
    if (installed.has('cargo')) tools.push('a line under [dependencies] of Cargo.toml')
    if (tools.length) {
      const list = tools.length === 1 ? tools[0] : `${tools.slice(0, -1).join(', ')} or ${tools.at(-1)}`
      return { kind: 'hint', text: `This sandbox runs WebAssembly packages: try ${list}.` }
    }
    return { kind: 'hint', text: 'This sandbox runs WebAssembly packages; run ls /pkg to see what is installed.' }
  }
  const hasRequired = !spec.requires || spec.requires.every(name => installed.has(name))
  if (hasRequired) {
    return { kind: 'hint', text: (spec.text as string), ...(spec.run ? { run: spec.run } : {}) }
  }
  if (spec.fallbackText) return { kind: 'hint', text: spec.fallbackText }
  return null
}

/**
 * Suggestions for a command the shell could not find: a semantic UNIX-to-sandbox hint
 * (`COMMON_COMMAND_HINTS`, filtered to installed tools), an installed command it is close to
 * (`pyhton` -> `python`), `pip install <name>` when the wheelhouse has a distribution of that
 * name, and an install command when the caller's registry (`installable`, name -> install
 * command) has it. `canInstall: false` says who can install instead. Returns
 * `{ command, title, suggestions: [{ kind, text, run? }], fallback }`, or null for any other line.
 */
export function explainMissingCommand(stderr: string, { commands = [], wheels = [], installable = {}, canInstall = true }: { commands?: Iterable<string>, wheels?: string[], installable?: Record<string, string>, canInstall?: boolean } = {}) {
  const command = missingCommand(stderr)
  if (!command) return null
  const installed = new Set(commands)
  const suggestions: Suggestion[] = []
  const hint = resolveCommandHint(command, installed)
  if (hint) suggestions.push(hint)
  const max = command.length <= 3 ? 1 : 2
  const close = [...installed].filter(name => name !== command)
    .filter(name => Math.abs(name.length - command.length) <= max)
    .map(name => ([name, distance(command, name)] as const))
    .filter((entry): entry is readonly [string, number] => entry[1] <= max)
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 3)
  if (!hint) {
    for (const [name] of close) suggestions.push({ kind: 'typo', text: `Did you mean ${name}?`, run: name })
  }
  const pkg = Object.hasOwn(installable, command) ? installable[command] : null
  if (pkg) suggestions.push(canInstall
    ? { kind: 'pkg', text: `Install it: ${pkg}`, run: pkg }
    : { kind: 'pkg', text: `It can be installed with ${pkg}. ${ASK_OWNER.replace('of this page.', 'to install it.')}` })
  const dist = normalizeDist(command)
  if (wheels.map(normalizeDist).includes(dist)) {
    suggestions.push({ kind: 'pip', text: `${command} is a Python package. Install it with pip install ${dist}, then use it from python3.`, run: `pip install ${dist}` })
  }
  return { command, title: `There is no command called ${command}.`, suggestions, fallback: MISSING_COMMAND_FALLBACK }
}

/**
 * Suggestions for a Python `ModuleNotFoundError: No module named 'x'`: `pip install <dist>` (or
 * `%pip install` in a notebook) when the wheelhouse has it. Null when nothing installable matches.
 */
export function explainMissingModule(text: string, { wheels = [], notebook = false }: { wheels?: string[], notebook?: boolean } = {}) {
  const module = /ModuleNotFoundError: No module named '([^'.]+)/u.exec(String(text ?? ''))?.[1]
  if (!module) return null
  const have = new Set(wheels.map(normalizeDist))
  const dist = [Object.hasOwn(IMPORT_TO_DIST, module) ? (IMPORT_TO_DIST as Record<string, string>)[module] : null, normalizeDist(module)]
    .find((name): name is string => typeof name === 'string' && have.has(name))
  if (!dist) return null
  const run = `${notebook ? '%' : ''}pip install ${dist}`
  return { module, dist, title: `${module} is not installed yet.`, suggestions: [{ kind: 'pip', text: `Install it: ${run}`, run }] }
}

import { HTTP_EGRESS_PRESETS } from './http-presets.ts'
export { HTTP_EGRESS_PRESETS }

/**
 * Machine-readable self-healing recovery hint for coding agents based on a failure/code/stderr.
 * Always returns `{ code, retryable, action, suggestedFix, ... }` or `null` when unknown.
 */
export function suggestRecovery(failure: unknown, { stderr = '', code = null, missingCommand: missing = null }: { stderr?: string, code?: string | null, missingCommand?: { suggestions?: Suggestion[] } | null } = {}) {
  const errCode = String(code ?? (failure as FailureLike | null | undefined)?.code ?? '')
  const text = String(stderr ?? '')
  if (missing && Array.isArray(missing.suggestions) && missing.suggestions[0]) {
    return {
      code: 'COMMAND_NOT_FOUND',
      retryable: true,
      action: 'use_suggestion',
      suggestedFix: missing.suggestions[0].run ?? missing.suggestions[0].text,
      suggestions: missing.suggestions,
    }
  }
  if (/chronolog_proc:unauthorized_or_undeclared/u.test(text) || /unauthorized_or_undeclared/u.test(errCode)) {
    const needsSource = /\bgit\b|chronolog::source|tendril::source/u.test(text)
    const needsDb = /\bsql\b|sql_exec/u.test(text)
    const writes = needsSource ? ['source'] : needsDb ? ['db'] : ['source', 'db']
    return {
      code: 'TOPIC_WRITE_UNDECLARED',
      retryable: true,
      action: 'declare_writes',
      requiredWrites: writes,
      suggestedFix: `Re-run with writes: ${JSON.stringify(writes)}`,
    }
  }
  if (/http:(?:denied|unavailable|approval)/u.test(text) || /http:(?:denied|unavailable|approval)/u.test(errCode)) {
    const origin = /(https?:\/\/[^/\s'"]+)/u.exec(text)?.[1] ?? null
    return {
      code: 'HTTP_APPROVAL_REQUIRED',
      retryable: true,
      action: 'approve_http_origin',
      origin,
      presets: HTTP_EGRESS_PRESETS,
      suggestedFix: `Run it with network access: exec(cmd, { network: ${origin ? `['${origin}']` : "'any'"} })`,
    }
  }
  // Of what a program prints only what the shell says of the limit counts: a file may be called fuel.ts
  if (/^SIGXCPU$|fuel/iu.test(errCode) || /\bstatus 152\b|CPU time limit exceeded|fuel_exhausted|OS_FUEL/u.test(text)) {
    return {
      code: 'FUEL_LIMIT_EXCEEDED',
      retryable: true,
      action: 'increase_fuel',
      suggestedFix: 'Narrow the command scope or re-run with a higher maxFuel budget',
    }
  }
  // `CONFLICT (content)` of a git merge is none of these
  if (/CONFLICT|expectedVersion/u.test(errCode) || /VFS_CONFLICT|expectedVersion/u.test(text)) {
    return {
      code: 'CONCURRENT_EDIT_CONFLICT',
      retryable: true,
      action: 'reread_and_retry',
      suggestedFix: 'Re-read the file to obtain the latest version and re-apply the edit',
    }
  }
  if (errCode === 'SANDBOX_EDIT_NOT_FOUND') {
    return {
      code: 'SANDBOX_EDIT_NOT_FOUND',
      retryable: true,
      action: 'inspect_fuzzy_match',
      suggestedFix: 'Use the closestMatch line numbers and snippet to correct oldText',
    }
  }
  const fields = (failure as (FailureLike & { next?: string, body?: string, title?: string }) | null | undefined)
  return fields?.code
    ? { code: fields.code, retryable: false, action: 'inspect_error', suggestedFix: fields.next ?? fields.body ?? fields.title }
    : null
}
