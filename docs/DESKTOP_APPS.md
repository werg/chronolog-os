# Shared applications for Chronolog Desktop

Every app on the Desktop opens in a window that is either private or shared. A private window keeps its history in this browser. A shared window keeps its history in the workspace, and every member sees the same accepted state. This guide covers the mechanics every window shares, then each app. For portable Wasm packages, see [Install portable Wasm apps](PORTABLE_APPS.md).

## Open a window

Use the page URL of a [current Desktop](../README.md#try-a-desktop) and open the Apps drawer. **New windows** in the taskbar chooses where the next window opens: **Private** or **Shared**. Anyone who may write here starts on **Shared**, including a visitor without an account on a page that lets anyone write; choose **Private** to keep a window to yourself. Read-only visitors can watch shared windows and use private ones. A visitor without an account shows a name made from its device key, such as "Calm Otter 3f", the same on every visit. Reopening the page restores the workspace's shared windows.

| Window | Where it executes |
| --- | --- |
| Bundled games | Browser sandbox with an opaque origin, no external frame URL. Private history or shared checkpoints. |
| Freedoom: 4-player co-op | A simulation worker in each player's browser, with per-seat inputs, rollback and shared replay. |
| Terminal, Pi and other process windows | A private browser VM, or a shared Chronolog process that each browser renders. |
| Shared Browser | Every member's own browser, in a sandbox. The site loads through one member's computer, with the `chronolog-browser` companion. |
| Files and Process Manager | Browser views over the workspace. A private window can still read and edit shared files. |
| Installed Wasm packages | The browser that acts runs each step. |

A new Desktop keeps the access its creator passes with `--access`. The public demo is created with the template's `demo` preset, `tendril page new <slug> --template desktop --preset demo`, which lets anyone with the link write without an account (`write-anonymous`) and starts the primary scene on arrival. For a page that already exists, run `tendril page access <slug> write-anonymous`.

The page fetches its own compressed app bundles on demand and checks the SHA-256 of each one. It needs its published assets and a workspace session for collaboration. Visitors need no companion service.

## Share a window

Open **Fifteen** in two browser profiles with write access, with **New windows** on **Shared**. Both see the same window. Slide tile 9 left in one profile, then slide tile 1 up in the other. Open **History**, select an earlier point and choose **Fork** in the title bar to branch from it. The original window keeps going.

Each browser renders the upstream app in an isolated frame. The shared window manager orders settled edits and stores the app build, parent, command when available, digest and checkpoint reference. A writer must name the current head. Concurrent writes against one head can have only one winner. An out-of-date writer rejoins the latest accepted state and may lose uncommitted changes. **Settings → When my edits conflict** decides whether your browser retries a losing input on the new head or holds it for review; see [choosing how to handle a race](GENERIC_INTERACTIONS.md#choosing-how-to-handle-a-race). A shared fork refers to an existing checkpoint and has its own subsequent history. Anyone with access to the workspace can read shared checkpoints, including document contents.

A shared window retains the most recent 48 points. When the window manager and shared drive belong to the same log domain, saves up to 28 KiB commit with their VFS bytes. Larger saves and workspaces with separate domains stage immutable chunks first and commit the reference last, up to 4 MiB stored and 32 MiB decoded. Staged bytes can survive a rejected edit. Old files remain in the shared drive after history eviction or window close. The browser validates size and SHA-256 on restoration.

### What a visitor's browser runs

A Desktop is lazy by default: each browser pays for what its visitor looks at or touches.

- **A window someone else opens** appears as a summary: its title, latest step, who signed it,
  the seats taken, and a small picture of the app if its author's app supplied one. Choose **Open**, its tab or a link to load the app. The app loads at once
  for the person who opened the window and for a seated player.
- **A shown window** restores the latest saved point. It does not replay the step that made it.
  The point is marked as signed and not replayed here. **Verify** in History replays it on this
  device.
- **A hidden window** (behind another window, or in a background tab) waits. It catches up when
  it is shown again.
- **An app runs here** only while you act in it. An Emscripten window stops its frame loop after
  restoring a point, until you press a key or click.
- **Apps warm** only when a pointer rests on a launcher or it has keyboard focus, and only if the
  app is small and data saver is off.

The rule and the remaining exceptions are in [the lazy-everywhere audit](notes/lazy-everywhere-audit.md).

### How you know a result

Every result from someone else carries a badge that says how your browser knows it:

| Badge | Meaning |
| --- | --- |
| **Signed by Ada · not checked** | Ada's device ran it and signed the result. Your browser shows it without running it. |
| **Signed by Ada · checked in your browser** | Your browser ran the step again and got the same result. |
| **Signed by Ada · proved (zk)** | A zero-knowledge proof of the result was checked in your browser, without running the step. **Check the proof again** checks it once more and says whether it still holds. |
| **Signed by Ada** | A plain signed change with no step behind it, such as a file saved from Files. Every browser takes it as it is, so there is nothing to verify. |
| **Ran in your browser** | You made it, or your browser ran the step itself instead of taking a signed result. |
| **Waiting for a signed result** | Nobody has signed this step yet. Your browser runs it if you act on it. |
| **Overturned** | Your browser ran the step and got a different result. It shows its own and reports the difference. |
| **Ada's preview · not checked** | A small picture Ada signed of her window. It is not the result: open the window to see and check it. |

Each command's badge speaks for that command alone: a step someone else's command left unchecked does not mark yours.

Under a shared terminal, the strip shows the latest result's badge. **Who ran what** lists every kept command. Choose one to see the command, who ran it, when and how it ended. **Verify** runs that command's steps again in your browser and shows what it fetched and the fuel it used while it runs, then whether the result matches. **Jump to that moment** links to the point in the page's history where the command ran (`#/?t=<fact id>`). **What it read** lists every drive path the command looked up and what it found there: a file with its size, a folder, a link, or "not there" for a path it looked for and did not find. The list describes files by their content, never by version or time, and every browser shows the same list whether it ran the command or trusted it. The OS keeps it for runs that read up to 64 paths (`result.reads`); for a larger run it keeps only the count, or, where that is not known, only that it read more. The page never waits for a check: results show at once and their badges change when the evidence arrives.

In **Files**, **Where from?** names the command or save that made the selected file, who ran it, when, and its badge. **History of this file** lists the kept commands that wrote it, newest first. The OS keeps each run's write id (`opId`, which the drive names on what it wrote), the fact that carried it (`factId`, which history and a moment link name) and the drive paths it wrote, for its last 32 runs (`{ query: 'result', opId }`, `{ query: 'wrote', path }` on the OS topic, and `pathProvenance` / `fileHistory` in `@chronolog/wasm-os/provenance`). A file saved directly, for example from Files, shows its author and time without a command. Nothing is read until you ask.

**What my browser did**, in the status bar, shows what this browser downloaded, how many programs it started, and how many steps it ran itself, trusted, checked or took from a proof, the fuel it spent running them, and the same for each open window, for example "You downloaded 1.2 MB; you trusted 14 signed steps and checked 1". It reads the counters only while it is open.

### Welcome and the shared desktop

Opening the page for the first time shows **Welcome** even when other people are working. You can browse the introduction while the taskbar updates. Choose **Enter desktop**, open an app or select a window to join in. Closing Welcome affects only your view. Your browser remembers the choice for this Desktop. To reopen the guide, click the Chronolog OS logo or press **Alt+Shift+G**.

A direct link to a window, file, scene or app goes straight to its destination. Share a link ending in `#/overview` when you want everyone to see the introduction, including returning visitors.

### Invite and links

A shared window's **Invite** button copies a link to that window and shows it as a QR code to scan with a phone. Whoever opens the link lands in the window. The dialog says who can use it: on a page that lets anyone write, no account is needed; on a page for signed-in writers, others can watch until they sign in.

The Desktop follows these links when a page opens or when its address changes:

| Link | Opens |
| --- | --- |
| `#/window/<id>` | That shared window, focused. If it was closed, the Desktop says so. |
| `#/window/<id>/seat/<n>` | That game window, with seat P`<n>` highlighted and its **Join** button focused. Taking the seat is still your click; if someone took it first, the window says so. A free seat's **Invite** button makes this link. |
| `#/app/<id>` | A new window of that app in your default scope: `terminal`, a bundled app such as `fifteen` or `life` (the Game of Life), or a program such as `pi`. |
| `#/scene/<id>` | A Welcome scene: `fork`, `freedoom`, `excalidraw`, `chess`, `life`, `terminal` or `rewind`. |
| `#/fifteen=9.13.11` | A replay of those Fifteen moves in a private window. |
| `#overview`, `#featured-apps`, `#chronolog-crdt` | That section of the Welcome window. |
| `#/?t=<moment>` | The whole computer at that moment, read-only (see [Time travel](#time-travel)). |
| `#/?w=<window>`, `#/?f=<path>` | That window, focused, or that file in Files. With `t=`, the window or file as it was at that moment. |

The parts of a `#/?` link combine, for example `#/?t=<moment>&w=<window>&f=/home/ada/project/notes.txt`. **Copy link** makes one: on a moment, on a window at a moment, on a file in Files, and **Copy link to this window** in a shared window's ⋯ menu. A visitor without an account can open it on a page that anyone can read. When a part cannot be shown, the Desktop shows the rest and says why in a sentence: the window was closed, the file is not there now, that moment is not in this device's history yet, or this page cannot show it.

A link keeps a confidential branch prefix such as `#~team/window/<id>`. After the Desktop follows a `#/window/` or `#/app/` link it removes it from the address bar, so a reload does not open the window again. A moment link stays in the address while the moment is shown, so a reload shows it again, and goes when you choose **Back to now**. `?demo=replay` with or without a `#fifteen=` path, `?demo=history` and `?demo=1` still work.

### Live drafts

A shared window is a signal group. Every device that has the window open joins it, and the window's title bar shows who else is viewing. In a shared terminal or other process window, your unsent input and cursor reach those devices before you submit. Only the submitted operation changes the shared state, and it reaches everyone through the log. There is no Join button: closing or hiding the window leaves the group. Type sensitive input in a private window, which shares nothing.

Drafts are best effort. A frame can be lost or arrive late, and nothing is buffered while a window is hidden. Saves and commits never depend on them.

### Presence and appearance

The peer count includes this tab and the people and agents the page's presence reports. Idle tabs can drop out and closed tabs can linger until cleanup.

### Who can do what, and moderation

**Who can do what** in the People menu says what you are on this page and why: administrator, member (the owner let you in), signed-in guest, guest (anyone with the link, no account), visitor (can only watch) or banned. It lists what you can do, each with its reason: open windows (guests up to 4 of their own; a full room never closes someone else's window for a guest's), type in terminals and programs, change files, use watch-only windows, how many changes a minute a guest may make, and ask for root (members only). The page's log decides each of these on every device; the panel only reads the rules.

Administrators also see the guests present and banned. A guest is named by its device key ("Calm Otter 3f", with a device fingerprint), never by the name it gives itself; that name is shown beside it as "calls itself …". For each guest:

- **Kick** closes the guest's shared windows, frees the seats it held and stops its programs. The guest can come back.
- **Ban…** stops that device from making changes on the page: every device refuses its later changes. The dialog can also undo what the guest did in the last 10 minutes, the last hour, or as far back as this device holds. Undone changes are withdrawn from the page's log for everyone. A change someone else made on top of them can then be refused too; the result says how many.
- **Unban** lets the device make changes again.

The administrator section also sets who can use the page (anyone with the link, signed-in visitors, or watch only), whether guests can type in terminals and programs (off: they watch them; members still use them), and how many changes a minute guests may make (normal: 30 per guest; strict: 10 per guest and 100 for all guests together). Each app window and each program window (a Python prompt, Pi, a running job) can be made watch-only for guests: they see it but cannot type into it, click it or stop it. The Shared Terminal's command line follows the page setting.

A guest is one browser. Someone who clears it comes back as a new guest with a new name, and the panel says so. For bans that stick, let only signed-in visitors use the page: a ban then also covers their account. Every device also refuses a banned device's live signals: its cursor and presence stop reaching others.

### A second screen, live cursors and the tour

Alone on the page, the Desktop invites you to open it on a phone, in another browser or in a private window, with the page's link and a QR code. Another tab of the same browser counts as you: it shares this browser's key, so it does not show up as a second person, though your pointer shows in your other tabs. When someone joins, the Desktop says so ("Brave Fox 10 joined") and the invitation goes away. **People → Invite** and **People → Take the tour** are always there.

In a shared window, each device that has it open sees the others' pointers with their names, an avatar per viewer in the title bar (ringed for whoever is using that window), and in a shared terminal what each person is typing before they press Enter. A program that takes over the terminal, such as nano, shares only that someone is typing. Over a drawing surface such as the Game of Life board, a pointer lands on the same cell on every screen. A frame app such as the Notebook shows who has it open, and shares a place only when the app posts one (below). Visitors without an account appear under their guest name. All of it travels in the window's live group and is never saved.

An app in a window can share its own place, so others see the exact board cell or notebook cell rather than a pointer over letterboxing. It posts `{ type: 'presence', cell, at }` on its Desktop port (an app in the page dispatches an `app-presence` event with `{ cell, at }` on its window instead). `cell` is the app's own name for the place, such as `"12,7"` for a board cell or a notebook cell id: at most 64 of `A-Za-z0-9_.:,-`, or `null` to clear it. `at` is `[x, y]` from 0 to 1 over the app's own surface, or `null`. Every device checks these like any other viewer's fields and drops a bad value. The app receives the other viewers as `{ type: 'presence', viewers: [{ key, label, color, cell, at, on, typing }] }`, with `on: 'app'` for places posted by the app; the Desktop draws no pointer for those over the app, which draws them where only it can.

The tour walks through real actions: bring a second screen, play multiplayer Freedoom peer to peer (when you may write), run a command in the shared terminal ("Run it for me" really runs it), draw in the Game of Life, run a notebook cell, rewind. A step that waits for something finishes when it happens, such as a person joining or the command finishing. Escape or **End tour** stops it.

### Time travel and private forks

**Time travel** (in the command palette, or **Alt+Shift+[**) opens the history bar above the taskbar. Drag to an earlier moment to see the files and windows of that time, and restore a file or folder from it. **Close** puts the bar away and returns to now. **Escape** goes back to now, then closes the bar.

**Fork from here** opens a private copy of the whole computer as it was at that moment, and **Fork** in the bar copies it as it is now. Anyone who can open the page can do this, including a visitor who may only read. A purple bar marks the fork. Its terminals, files, programs and notebooks run in this browser only: other people see nothing of it, and nothing done in it is written to the shared computer. **Back to shared** shows the shared windows again, and the **Private fork** button in the status bar returns to the fork. **Compare** lists what differs from the shared computer, and **Discard** deletes the fork.

A tab holds one fork at a time, in memory: reloading the tab deletes it. App windows such as the Notebook or Chess open from their last saved point before the moment. Live games and package windows stay in shared, and the purple bar says how many.

### The network indicator and working offline

The status bar says how this page is connected, from what the session reports: "Just you", "Direct to 2 people" (WebRTC links between your devices), "Direct to 1 of 2" (the host passes live cursors and changes on to whoever no link reaches yet) or "Offline · 3 changes waiting". Its panel lists each person as a direct link or through the host. Your changes are signed on your device and everyone checks the signatures, so the host cannot change or forge them. The host also gets your changes, to store them for people who come later. On a public page the host, and anyone with the link, can read what is there.

Offline, keep working: your changes are saved on this device. When the network is back they go out, and the Desktop says "Synced 3 changes". A linked person may get them sooner, directly. **Go offline** in the indicator's panel takes the page off the network as if the device lost it: direct links close, nothing syncs with the host and live cursors stop, while you keep working. **Back online** links, syncs and sends what waited. The panel also says how many direct links are open and whether the live signal stream is open, as the page's session reports them.

A short drop (a tunnel, a laptop waking, Wi-Fi switching) changes nothing on screen: the page reconnects on its own, the indicator keeps what it showed with "Reconnecting…" as its tooltip, and no "Synced" message follows. The indicator says Offline once the page has been offline for 8 seconds; its panel always says the true state. **Go offline** shows at once.

A large download says how much has arrived out of its size, for example "Loading the match · Downloading 6.1 MB of 15 MB · 41%" while Freedoom's game data arrives. The percentage appears only once the server has stated every part's size; otherwise the Desktop shows how much has arrived so far. Pointing at or focusing an app's launcher fetches its data ahead only when it is under 512 KB, never under data saver or on a 2G connection, so Freedoom's data and the Python image load only when you open them.

### Programs that reach the network

A program in a shared window, such as `pip install` or a notebook cell that downloads a file, reaches the internet only through the browser of the person who started it, and only with their approval. Their Desktop asks which program it is ("pip (Python)" or the notebook's name), what it wants (to download from a site, or to send data to it) and the full address, and says that the answer is saved in the page for everyone. **Allow once** allows this request. **Always allow** *site* remembers the site in this browser for later requests, including ones that send data (POST, PUT, DELETE). **Don't allow** answers the program with a refusal. The network panel's **Network access you allowed…** lists the remembered sites, for which program and since when, with **Revoke** for each. The browser makes the one request directly, without cookies or saved logins, and no server relays it. The answer goes into the page's log with a signed receipt, so every device sees the same bytes.

### When something goes wrong

Errors say what happened and what to try next, in plain words. The code stays on a small line below, for reports.

- **A command that does not exist.** `sh: pyhton: command not found` is followed by "Did you mean python?" for a close command that is installed, or "numpy is a Python package. Install it with pip install numpy" for a wheel this OS has. Nothing is suggested that is not really there.
- **A missing Python module.** `ModuleNotFoundError: No module named 'PIL'` suggests `pip install pillow` only when the image has that wheel.
- **A command that runs too long.** Ctrl-C while a shared terminal's command runs stops it at once and shows "^C Stopped. Nothing was recorded.": the command ran on a worker of its own in your browser, and nothing was signed. A private terminal cannot stop a command this way yet: its output shows when it ends. A program running as a job (`python`, `nano`, `bc`) runs in slices of about a second, so Ctrl-C ends it at the next slice even when it never waits for input; a program without its own handler ends with status 130. In the notebook, Interrupt before a cell is signed leaves the kernel as it was.
- **Time and memory limits.** A program that runs out of time ends with status 152 and "This program reached its time limit. Press Ctrl-C to stop a running job; very long work may need a higher limit set by its package." Running out of memory has its own message. Limits come from the package; there is no command to raise them.
- **A refused change.** "You cannot change files here. Open a private terminal to work on your own copy, or ask the owner or an admin of this page." A program's own error output is shown as the program wrote it.
- **Loading.** Opening something not yet on this device shows how much has arrived, such as "Opening… (2.1 MB loaded)", counted from what really came from the host and other people.

Every code the OS can report has its words in `@chronolog/wasm-os/friendly-errors`. A failure records a fixed code, never a browser's own error text, so every browser records the same thing.

### Keyboard, screen readers and appearance

Everything on the Desktop works from the keyboard. **Alt+Shift+/** (⌥⇧/ on a Mac) lists the shortcuts that work right now, including those of the focused window:

| Keys | Does |
| --- | --- |
| Ctrl+K (⌘K) | Search apps, windows and files |
| Alt+Shift+A | Open or close the Apps menu; type to filter, Enter opens the first match |
| Alt+1 … Alt+9 | Go to that window in the taskbar |
| Alt+Shift+↓ / ↑ | Next or previous window |
| Alt+Shift+← / → | Move the window to the left or right pane |
| Alt+Shift+− / = | Make the left pane narrower or wider (or focus the divider and use the arrow keys, Home, End, Enter) |
| Alt+Shift+M | Maximize or restore |
| Alt+Shift+H | Minimize: the window leaves the screen and keeps its taskbar button |
| Alt+Shift+W | Close the window, if you may |
| Alt+Shift+T | Go to the taskbar; the way out of a terminal, where Tab completes |
| Alt+Shift+G | Open or close the Welcome guide; closing it puts focus back where it was |
| Escape | Close the menu, palette or dialog |

The keys name physical keys, so they work on any keyboard layout and with Option on a Mac. The Desktop takes them before the focused window, so a terminal program does not see Alt+Shift plus these keys. In the taskbar, the arrow keys move between window buttons. The first Tab on the page offers **Skip to windows** and **Skip to taskbar**. Apps add their own keys through `desktop-keys.mjs`, and a key can have only one owner.

For screen readers, each window is a region named after its title and whether it is private or shared. A terminal reads new output aloud line by line, and a burst of output is read as its first ten lines and a count. A Notebook cell is named by its kind, number and run state ("Code cell 2, run 4"), and its outputs are a labelled group. Status messages and toasts are read politely, and error toasts are read at once. In nano and other full-screen programs, only what matters is read: the message or status line when it changes, and the line the cursor moves to, not the whole screen. The Game of Life and Freedoom boards carry a description that is refreshed every two seconds, such as "Game of Life, generation 1,204, 342 live cells, running normal. Cell column 3, row 5. Playing: you (P1), Ada (P2)." Pausing, an empty board, low health, being down and running out of ammo are each said once. Chess reads the board piece by piece, says each move once ("Black knight g8 takes on f6, check."), and takes typed moves in its **Your move** field (e4, Nf3, O-O, e7e8q). A puzzle says what each move did and reads its status line when it changes, such as "COMPLETED!". An app inside a window gives its frame a language, a title and a main landmark, and its own title names the frame ("Puzzles: Net"). At 200% zoom, a narrow window keeps its title and Close button, and in Windows Contrast themes pressed and selected buttons are outlined.

**Settings → Theme** matches the system until you choose Light or Dark. It styles the desktop, app controls and Fifteen display, and dungeon colors and game palettes keep their meaning. **Settings → Motion** follows the system's reduced-motion setting, or always reduces or always allows the window animations. A system request for more contrast gives darker text, stronger borders and solid panels. Windows Contrast themes (forced colors) keep window borders, the focused window and title-bar icons visible. **Settings → Sounds** is off until you turn it on. Its three quiet sounds mark a window you open, a notification and an error, and play only after you have clicked or typed on the page. All three settings are kept in this browser. [Accessibility notes](notes/accessibility.md) list what is covered and the known gaps.

### Phones and touch

On a phone or a narrow window the Desktop shows one window at a time, with the others in the taskbar. Swipe the title bar sideways for the next or previous window. On a wider touch screen, drag a title bar onto the other pane to swap the two, and drag the divider to resize; the close, minimize and maximize buttons are large enough for a finger. Controls stay clear of the notch and the home indicator.

When a terminal has the focus on a touch screen, a key bar sits above the on-screen keyboard: **Esc**, **Tab**, **Ctrl**, **Alt**, the arrows, **Ctrl-C** and `|`, `~`, `/`, `-`. **Ctrl** and **Alt** apply to the next key, from the bar or the keyboard: Ctrl then C stops the running program, Ctrl then L clears the screen. The keys send what a hardware keyboard sends, so full-screen programs such as `nano` and `less` work. Tapping the bar keeps the on-screen keyboard open. Ctrl-C is typed into the program like any key; its terminal turns it into SIGINT, which reaches the program where it waits for input. A paste from the context menu or a long press goes in as typed. The terminal and the notebook stay above the keyboard, and text fields do not zoom in iOS Safari. Games have their own touch controls. A browser too old for the Desktop's programs gets a page that names the versions that work (Safari 18.4, Firefox 131, Chrome 137 or later) and what it is missing. [Browser support](notes/browser-support.md) lists what each browser needs.

## Apps

### Terminal and Python

**Terminal** opens a shell. With **New windows** set to **Shared**, it opens a shared shell. Run `ls` in one browser and `pwd` in another. Each submitted command records its working directory and output with the drive update. Peers display the retained transcript without running the command again. Drafts stay on the device. Each stream retains up to 64 entries with a character budget, and each output channel is clipped after 4,096 characters.

Every Desktop has the commands converted from nixpkgs under `/pkg`, among them `nano`, `less`, `lua`, `sqlite3`, `bc`, `gawk`, `sed`, `diff` and `xz`. Programs that use the terminal run in it as foreground jobs. Type `nano notes.txt`, `sqlite3`, `python`, or `ipython`: the program takes over the window, your keys go to it, and the prompt returns with its exit status when it ends. **Back to shell** leaves it running, and `fg` returns to it. In a shared terminal everyone sees the same screen, every batch of keys is one operation of the shared process, and the process window's history can rewind it or fork it while it waits for input. Non-interactive `python3 -c` and script invocations run directly as commands, while interactive `python`/`ipython` prompts and Notebook kernels run as resident CPython jobs.

#### Compile in the browser

With the image's Clang, `cc hello.c -o hello && ./hello` compiles, links and runs C in the terminal (also `gcc`, `clang`, and `c++`, `g++`, `clang++` for C++). It compiles with 128-bit SIMD unless told `-mno-simd128`. The terminal asks for colour (`CLICOLOR_FORCE=1`), so Clang's and wasm-ld's diagnostics are coloured; `NO_COLOR` turns colour off. When a build fails, `cc` adds one plain hint per known mistake after the diagnostics. It covers a header that is not there, a function used before its header is included (`add #include <stdio.h> at the top of the file: it declares printf.`), no `main`, a symbol that nothing linked defines, a missing library and a missing input file. An error with no known cause gets no hint. `cc -shared` makes a library, for `dlopen` and for other links: a program linked with `libz.so`, by its path or with `-lz`, takes what it needs of the library into itself, so it runs without the library's file. After a successful compile the terminal adds a note: `✓ Compiled in your browser in 2.4 s`, then the sha256 of each output file, read back from the drive. The time is how long you waited in this browser from pressing Enter. The browser that submits a command runs it, so the note appears only in that browser. The OS's runs keep no clock of their own. Code that does not embed the build time (`__DATE__`, `__TIME__`) builds to the same bytes from the same source, flags and image, so two people can compare the hashes.

A line that is a compile alone (`cc hello.c -o hello`, one output) is also a Chronolog build (`chronolog-build/cc/v1`, `packages/wasm-os/src/build-claims.ts`). Its key names the command's arguments, the OS image and everything the run read on the drive: each file by its bytes, each folder it looked in, each symlink by its target, and each path it looked for and did not find. Paths are taken relative to the working directory, so the same files in another folder are the same build. Your browser records its build under that key, and claims it when it attests on a public domain. If someone already claimed a build of the same inputs with the same bytes, the note says so, and the Desktop names them: "Your build of hello matches Ada's bit for bit". A difference counts only against a build that trusted builders claimed. Then the note says your browser recorded the difference. When only builders you do not trust claimed other bytes, the note says so neutrally: "Another builder's build differs; only trusted builders' results count". A line that does more than compile (`cc hello.c && ./hello`) is not claimed, because its read set covers the whole line. A run that read more than 64 paths keeps only their count, so it is not claimed either.

`pip install` builds a source distribution in the OS when the image has everything a build needs. These are the dynamic CPython that loads extension modules, its C headers (`/pkg/python3/include/python3.13`), processes, and `cc`. pip's build isolation installs setuptools and wheel offline from the image's wheelhouse. The build backend runs as a child of the pip job. setuptools compiles with `cc` and links a side module with `cc -shared`. The wheel is tagged `cp313-cp313-wasi_0_0_0_wasm32` and installs into `/mnt/shared/.venv` like any other. Wheels still come first. When pip built a wheel, the terminal notes `✓ Built mmh3 from source in this OS` with the wheel's sha256 as pip printed it. Without one of those pieces pip installs wheels only, and a source-only project fails with a message that names the missing piece. A build's requirements must be in the wheelhouse: a child process cannot wait for the owner to approve a download. Projects built with meson-python or another backend that needs native tools beyond `cc` do not build yet.

`sudo <command>` asks the people present to let you run one command as root. On the Desktop only members (people the page owner let in) may ask or vote, and a request needs at least two yes votes, yours included. Guests, signed in or not, get `sudo:voter_not_allowed`. Anyone can open the public demo without an account, so one person with many tabs could otherwise vote root through alone.

### Notebook

**Notebook** opens a Jupyter-style notebook whose cells run in a CPython kernel process of the Desktop. The notebook document is shared like any window. Each run is a signed operation of the kernel process, so a peer shows the recorded outputs without running the cell again.

- **Plots.** A matplotlib figure that is still open when a cell ends is drawn as a PNG under the cell. The image ships `matplotlib 3.11.2` (with FreeType, HarfBuzz, Qhull, and the `Agg` backend) in `/pkg/wheels`, so `%pip install matplotlib` installs it offline from the wheelhouse. A plot over 8 KB is written to the shared drive as `/shared/.notebook-outputs/<sha256>.png`, and the notebook keeps only a reference to that file. Opening a notebook therefore reads only its text. Each plot is read when it scrolls into view, and it is shown only if the file matches its sha256. **Export .ipynb** puts the plots back into the file.
- **First run.** The first cell on a device that has not loaded Python yet shows the download under the cell, "Downloading · 12 MB so far", until the image is in. It counts the bytes received; a package's full size is not known in advance, so there is no percentage. Later cells load nothing.
- **`%pip install`.** While the cell runs, it shows each download as pip makes it: "Waiting for the owner's browser to fetch numpy-….whl · 2 wheels, 3.1 MB so far". Each request goes through the owner's approval and the owner's browser, and its response is recorded with a receipt. When the cell ends it says what happened: "Installed tinyhello-1.0. Downloaded 1 wheel (3 KB) through the owner's browser.", or "Already installed".
- **The kernel line.** Above the cells: "Python 3.13 · idle". Its ⓘ says, in plain words, how many runs the kernel has made, where it came from (the Python template or another kernel) and who shares it. Starting, forking or restoring the kernel shows on this line for a moment, never in a cell's outputs. For debugging, the process id and state are the line's tooltip, and **Copy process id** copies the id.
- **Who ran a cell.** Under each run cell: "Ran 14/12/2026, 09:30", with the Desktop's trust badge, as on shared terminal results. The cell only names its run (the kernel process and the request). The kernel's process tree records each run as it folds the signed facts: the fact, its signer, a sha256 of the source and a sha256 of the reply (`packages/wasm-os/src/kernel-runs.ts`). The badge reads the signer and the fact from that record, never from the notebook. It also compares the cell's outputs, with the stored plots read back in, against the recorded reply: "Signed by Ana · output matches their run", "Output differs from Ana's run" (the output was changed after the run, or the cell names another run), "output of an earlier version" (the cell's source changed after the run), or "No signed run found". A run this tab made reads "Ran in your browser". Hover the badge for the details.
- **Edits at the same time.** Two people can edit, add, delete, move and run different cells at once, and every edit is kept. Edits to different lines of one cell merge line by line, and edits within one line merge character by character. If two people change the same place in a cell, both versions stay in the notebook: the second one sits right after the first and is marked "Edited at the same time as cell N", with **Keep this version** and **Discard this version**. A run whose cell was edited meanwhile keeps its output, marked "Output of an earlier version of this cell".
- **As of 5 min ago.** This runs the selected cell on a fork of the kernel. The fork starts from the last kernel state between cells at least five minutes old. The fork runs in a window of its own, and its output is shown next to the present output. The present kernel and the notebook are left as they are. If the kernel kept no state from that long ago, the panel gives the time of the earliest state it kept. The fork is a real process in the Desktop's log, and it ends (SIGKILL) when you close the comparison, compare the cell again or close the window. Opening the comparison again forks again. A comparison left running by a closed tab or a crash ends the next time this device opens the notebook: it is found among this device's own forks in the comparison's namespace, as the process tree recorded them.
- **Save picture.** Each save carries a small picture for others' window summaries: the last cell that ran and its output, or its plot. It shows only what the notebook recorded.
- **Cell links.** Each cell has a **Link** button (shown on hover, when the cell is selected, or on keyboard focus). It asks the Desktop to copy a link to that cell. Opening such a link scrolls to the cell, selects it and outlines it for a moment.
- **Publish page.** This downloads one HTML file with the cells, their recorded outputs and the plots, plus when each cell ran and, for each run this Desktop has checked, who signed it, and when the page was published. The page loads nothing and runs nothing; its policy is `default-src 'none'`. It is a snapshot to share as it stands. The live notebook stays in the Desktop's log.

### Puzzles and Fifteen

The Apps drawer lists 40 games from Simon Tatham's Portable Puzzle Collection, compiled to Wasm. Each game is its own app with its own download, checkpoints and history. Fifteen is the demo's built-in game.

In a shared window, Fifteen can advance an up-to-date peer by executing the slide against the prior board and comparing the resulting observation. It can fall back to a checkpoint. The other games reopen from their shared saves.

#### Play the demo

On the Welcome screen, choose **Watch a replay**. The built-in Fifteen app needs no local server. Its real Wasm engine plays three moves. **Rewind it yourself** instead opens Fifteen with the same three moves already recorded, ready to rewind. Open **History** on narrow screens. The journal shows how a movement becomes a named command, how many bytes the command takes, and whether a second instance reproduced the observed result.

Select **Slide 9 left**, then **Fork** in the title bar. Try a different move in the copy and choose **Latest** in the original. **Replay this path** follows the selected point's ancestors, including a rewind followed by a new continuation. It plays in a disposable copy. **Stop playback** returns to the live app.

**Copy replay link** is available for verified paths from the built-in starting board with up to 47 slides. For example, `#/fifteen=9.13.11` contains only the tile targets. The recipient runs those moves afresh against their own copy of this demo. A link contains no source checkpoint or expected digest. It depends on this version's opening layout. The app rejects illegal moves.

#### What a match means

| Journal result | Evidence |
| --- | --- |
| Replay matched | A fresh instance restored the preceding save, interpreted a compact action, then returned the expected SHA-256 of its declared observation. |
| Edit matched | A bounded change to serialized project fields or a text splice reproduced the exact saved bytes. This check can run without opening another editor. |
| Checkpoint | A local recovery point, including unsupported actions or work omitted when the verifier queue is full. |
| Checkpoint only | Replay diverged, timed out or could not start. No claim of equivalence is made. |

The journal always retains an independent checkpoint. Command sizes are UTF-8 JSON sizes and exclude the checkpoint, metadata and digest. They measure replay instructions, not total storage. Saves retain private document data. Private checkpoints stay in this browser. Shared checkpoints go to the workspace.

The [bridge](../scripts/desktop-apps/bridge.ts) accepts an adapter with `save()`, `restore(bytes)`, and optional `label()`, `describe()`, `observe()` and `perform(command)`. An optional `preview()` returns a canvas (or `{ bytes, mediaType }`). The bridge sends a WebP of at most 16 KiB with the save, and the Desktop signs it into the shared write. Visitors who have not opened the window see that picture, labelled with its author. Only a visitor whose summary is on screen reads it. It is never part of the state. An automatic adapter calls `changed()` after relevant changes. The bridge groups notifications over 150 ms. For an observing adapter it rejects ongoing composition or pointer input and looks for two equal canonical strings at least 55 ms apart, with a limit of 16 observations. This is a heuristic. Later callbacks and hidden state can still change.

An observer chooses which facts matter. The puzzle adapter uses the engine's save with timer and cursor information excluded. Clicks, keys and menu actions have interpreters shared by the collection. Fifteen refines a click into a tile command. A drag or configuration operation can retain a label and snapshot alone.

The desktop runs one automatic verifier per window with a backlog of three. It keeps the live frame usable. Automatic execution is confined to supported puzzle interpreters. Project edits use an exact digest after reconstruction, with a 2 MiB limit on the diff inputs and a 2 KiB command limit. Larger projects retain checkpoints. No background replay of arbitrary shell commands, network actions or external file writes is performed.

### Excalidraw

Open **Excalidraw** from the Apps drawer. In a shared page it opens a shared window with a small architecture diagram. Draw as usual. Each settled edit becomes a checkpoint named after the change, such as *Added rectangle 'Cache'* or *Moved diamond 'Database'*. Use the history bar to rewind and **Fork** to continue from an earlier drawing in a separate window. The window runs offline: no collaboration server, library downloads, embeds or AI features. English is the only interface language. **Licenses and source** in the main menu downloads the notices for Excalidraw, React, the other bundled packages and the fonts.

When two people edit at once, the later write merges by element id. New shapes, deletions and edits to different shapes combine. Edits to different properties of one shape combine too. Two changes to the same property of one shape, or an edit to a shape the other person deleted, keep the later edit in **Recent** for review. **Undo my edit** removes only your change.

### Chess

**Chess** opens on the Two Knights Defense after 4.Ng5, with Black to move. Drag or click a piece to move it. The rules refuse an illegal move, and nothing is shared. Under **White** and **Black**, choose who plays each side. Choose **Engine move** to let Stockfish move for the side to move. When the engine owns the next side, the browser that made the previous move runs the search. With both sides set to the engine, the engine plays the game out. Fork an earlier move from the title bar to play a second line. The engine can then continue both lines.

The window shares one game. PGN tags merge one by one, and each move is keyed by its ply and its line. When two people move on the same position, one move joins the game. The other move stays in **Apps → Resume** on that person's device and can be opened as a fork. A change of players combines with a move. **Save PGN** downloads the game in standard notation.

Stockfish 19 lite runs as single-threaded WebAssembly. It has a 16 MB hash and a fixed node count of 20,000, 100,000 or 400,000, and no time limit. The game records each engine move with the engine build, node count and hash size, and with what the search reported: its depth, its score and the start of its best line. A score is for the side that moved, in pawns or as mate in some moves; **≤** or **≥** marks a search that stopped with only a bound. After an engine move, the panel under the move list shows that score, the depth and the best line in standard notation. The bar beside the board shows the same score from White's side.

A browser that did not run the search shows the move as signed, with the Desktop's badge: **Signed by Ada · not checked**. **Verify** runs the same search again in that browser. The search must find the same move with the same depth, score and line. The badge then reads **checked in your browser**, and the move list marks the move **SF ✓**. If the search finds something else, the badge reads **Overturned** and the move list marks it **SF ✗**. The game keeps the signed move; fork the window to continue from your own. Your own engine moves read **Ran in your browser**. A move recorded by another engine build cannot be checked here and stays signed. The Desktop's own audit replay of a step runs the same check.

In a shared window, the move list names who made each move: hover a move to see **Played by** or **Stockfish, run by** a name. The names come from the window's signed history. In a shared window, you play **White** or **Black**, one side at a time. Someone who can write plays a free side as soon as the board opens, and the line above the moves names who plays each side. While you play a side, **Stop playing** is the only side button; it frees your side and you watch. To play again, choose **Play White** or **Play Black** for a free side. Only a side's player moves its pieces. Either player may press **Engine move**, change the players or the strength, or start a new game. Everyone else watches: they see each move as it lands and can still **Verify** engine moves in their own browser. The Desktop refuses a move from anyone but the side's player, so a stray click cannot move a piece. Each move names the side it was made for; replaying it checks that side was to move. A fork starts with both sides free. A side whose player saved nothing for ten minutes, not a move, an engine move or a setting, shows the player as **away** and a **Take over White** or **Take over Black** button; anyone who is not playing may take it. Starting to play counts as activity, so a new player has ten minutes for a first move. An administrator who removes a guest frees that guest's side. A player can undo a move with the window's history; a fork from an earlier move keeps both lines. Others' window summaries show a small picture of the board.

The board uses cm-chessboard and chess.js. Stockfish is GPL-3. **Stockfish source** and **Network** in the window download its corresponding source and its embedded NNUE network.

### NetHack

NetHack runs NetHackWeb and the upstream NetHack 5.0 Wasm engine. In a shared window, finish character creation and dismiss the welcome text. After a short pause at the dungeon prompt, Desktop shares the first turn. Another browser opening NetHack joins that window. Take turns and wait for the other screen to catch up. A menu or unfinished prompt can delay sharing. **Save** still works at a command prompt.

### Freedoom: multiplayer co-op

Play a multiplayer Doom clone (Freedoom): real-time co-op, peer to peer. Up to 4 players play together live, with no server, and every browser runs the game. Freedoom is the free game on the Doom engine; it is not id Software's Doom.

Open **Freedoom: 4-player co-op** from the Apps drawer, or **Play a multiplayer Doom clone**, the first card on the Welcome screen. The tour offers it right after bringing a second screen. It opens a shared window with four seats, P1 to P4, in Doom's player colours: green, indigo, brown and red. Each seat shows who holds it, by the name they show on the page or their guest name, whether they are ready, and **live** while their inputs arrive directly. Anyone who may write to the page chooses **Join** on a free seat; a reader can only watch. A seat whose player sent nothing for 15 sealed seconds shows **Take**, and anyone may take it. **Invite** on a free seat shows a link and a QR code that open the window with that seat offered.

A new match waits in the lobby: its clock does not move until every seated player chooses **I'm ready**. Until it starts, the lobby says how many friends you can bring, for example "Invite up to 3 friends to play together in real time", beside **Invite friends**, which shows a link and a QR code for the game; each friend takes a free seat. A ready player can choose **Start now** to begin without the others; they catch up when they are ready. Once the match has its first input, nothing waits: someone who joins later plays at once. There is no host and no one to wait for. Every viewer runs the engine; each seat sends its own inputs to the others and writes them to the page a second at a time.

Without a seat you are **Watching**, as the badge over the view says. A watcher's engine stops while the window is hidden or the tab is in the background, and starts again from the newest snapshot when shown.

Click the view to focus it. Use W/S to move, A/D to strafe, the arrow keys to turn, Space to use and F to fire; the Desktop's shortcut help lists them while the view has focus. On a touch screen, on-screen controls appear for a seated player: a stick to move and strafe, buttons to turn, use and fire. **Touch controls** shows or hides them anywhere.

The line under the view reports the connection from the engine's own numbers: the input delay (2 ticks, 57 ms), how many ticks it is predicting another player, the largest rollback in the last two seconds, and how much of the match is not yet sealed. A watcher sees how far behind the players it is. The dot is green, amber or red. When a player leaves mid-match the others are told, and that player stands still until someone takes the seat.

Sound plays from the WAD's own sound effects, as loud and as far left or right as Doom mixes it from where your marine stands and faces. The engine lists the sounds each new tick starts; the page plays them and nothing else uses them, so sound never changes the game or its digests. A sound from a tick that a rollback corrects is not played again. **Sound on** / **Sound off** mutes the game. It is on for a seated player and off for a watcher until they turn it on. The browser starts sound only after you click or press a key in the game, and a hidden window plays nothing. There is no music.

**Verify** replays the latest sealed stretch in a separate engine and compares every recorded digest. **Rewind** scrubs sealed moments, and **Take over from here** forks the match at one.

### Recordings

A Game of Life or Freedoom window can save its match as a recording. In **Rewind**, **Save recording** copies the match so far to `/shared/recordings/` on the shared drive: the sealed inputs of every seat, where the match started, and the state digests its players sealed. **Recordings** in the window's bar lists the saved ones. Anyone who can read the page can play one.

The player plays a recording like a video: Play and Pause (Space or K), one second back and forward (the arrow keys, J and L), a speed of 0.5× to 4×, and a slider to any moment. It runs the same engine on the same inputs, so each frame is the frame the players saw. As it plays, it compares each sealed checkpoint with the digest the players sealed and says how many match. If a copy was changed after the match sealed it, the player stops and says from which moment it differs. A recording is always labelled **Recording · not live**: nobody in it is here now, and it takes no input.

**Take over from here** continues the match from that moment in a new shared window, at the nearest sealed moment before it, for anyone who can write. A recording of the window you are in forks that window's match. Any other recording, including one whose window was closed, starts a new match from the recording's own inputs, which the Desktop stages on the shared drive first. That window's title ends in "from a recording", and everyone who opens it rebuilds it from those inputs.

The page includes [Freedoom Phase 2](https://github.com/freedoom/freedoom/releases/tag/v0.13.0) and a [Doomgeneric](https://github.com/ozkl/doomgeneric/tree/e257a09527062bfb986b6e5e0780839b6cbd5b71) port. Use **Credits** and **Engine source** in the window for licenses and corresponding source. See [one shared world, independent players](SHARED_INTERACTIONS.md#one-shared-world-independent-players) for how seats, inputs, sealing and saves fit together.

### Game of Life

Open **Game of Life** from the Apps drawer, or the `life` scene. Take one of four seats to draw; everyone else watches. Drag to draw and right-drag to erase. Pick **Glider**, **Glider gun**, **Pulsar** or **Soup** and click to stamp it; a preview in your seat colour shows exactly the cells it will place, centred on the pointer. **Turn** or R mirrors the glider and the gun. The board is a torus, so a stamp at an edge wraps around.

From the keyboard, focus the board and press an arrow key: a drawing cursor appears in the middle. The arrows move it one cell, and Shift with an arrow moves it eight. Space or Enter flips the cell under it, or stamps the chosen pattern there. A screen reader hears the cell's column and row and whether it is alive.

Pause, Step, Clear and the speed are shared: they act on everyone's board. The line beside them says who paused and who set the speed, and the list under the board names who paused, stepped, cleared, stamped or changed the speed, and who took or left a seat. Every viewer sees the others' pointers on the board. The seat that saves the shared snapshots signs a small picture of the board with each one. A visitor's window summary shows that picture before anything runs.

### Room Chat and coding agents

**Room Chat** carries replies, reactions and shared proposals. To connect a coding client, choose **Connect your agent** in Room Chat, copy the setup command and prompt for Claude Code or Codex, and paste the one-use code into the pairing form. Type `@local` followed by a request in the paired tab. The coding session must stay active. This route needs no publisher grant.

Choose **Thread** to follow a discussion or **Ping** to mention someone. The ping counter takes you to replies and mentions. For several requests, choose **Talk to @cloud** or **Talk to @local** once. Each text you send in that mode addresses the selected agent and stays visible to the room. End the agent chat to return to ordinary conversation. The agent receives each request separately.

Sign in on the live demo and try `@cloud Write a Python file that draws a triangle using ASCII.` Ordinary conversation stays in the room. Only the explicitly addressed message goes to the provider. Replies are public. Review code before saving under `/shared/proposals/`. Saving creates a new file without running it. Neither pairing nor Workers AI receives control of the surrounding page. The demo uses Qwen2.5 Coder 32B on Workers AI. During this trial, signed-in Free participants have three requests per UTC day. The service shares a daily limit of 24 requests across participants and pages.

### Browser (Direct & Shared)

**Browser** (backed by `@chronolog/browser`) works both as a standalone best-effort desktop browser without any companion and as a collaborative shared browser across a Shared VM.

- **Direct browsing (no companion needed).** Type any `localhost:<port>` dev server or iframe-compatible `https://` address into the address bar to load it directly inside the Desktop window, with multi-tab support, Back/Forward history, and reachability checks for local ports. For sites that refuse iframe embedding (`X-Frame-Options`, CSP `frame-ancestors`, or mixed-content HTTP on an HTTPS page), the browser offers one-click **Open in real tab** escape links (both on the blocked-site card and always available in the toolbar and strip).
- **Default OS browser.** Code and commands running inside Chronolog OS launch the Desktop Browser automatically: `browser [url]`, `open <url>`, `xdg-open <url>`, `sensible-browser <url>`, clicked terminal hyperlinks, Python's `webbrowser.open(...)` (via `$BROWSER`), `OSC 777;open-url;<url>` emitted by guest programs, and `wm` `openWindow` with `kind: "browser"`.
- **Shared browsing with the companion.** Click **Share together** (or start from the companion card) to browse one live website collaboratively over WebRTC with everyone in the Shared VM. Run `tendril share https://example.com`, enter the eight-digit code, and choose **Record it** or **Do not record**.

**Record it** keeps the page's contents and everything done on it in the log. Anyone who can read the workspace can step through it or play it later under **Recordings**. **Do not record** keeps everything between the open tabs, and nothing is left when you stop.

Scrolling is private. **Just me** lets you use the page alone for a while: nothing you do is shared or submitted. **Catch up** appears if someone used something your copy does not have. **People** decides who may act and who may only watch, and **Stop sharing** ends it. After a reload, enter the same code to continue.

- **Submissions.** When someone else submits something, you choose **Allow once**, **Allow here** or **Deny**.
- **Your sign-ins.** The page starts signed out. Passwords and card fields are never sent or logged, and only you can fill them in. Where you sign in, others see what your page shows. Their own copies load more from there only if you allow it under **People**, and then someone who tampers with their copy could read anything your account can see.
- **Public Shared VMs.** A recording keeps every address, click, typed text and what the page showed, and anyone with the link can read it. The window asks you to confirm this before it shares anything. Visitors choose **Join in** to take part.
- **Direct links only.** Someone who cannot connect directly to the person sharing does not see the page, unless the workspace offers a TURN server.
- **Which browser to use.** Direct browsing works in any supported browser; sharing with the companion works best in Chrome or Edge.
- **An older Desktop.** Direct browsing still works immediately; collaborative sharing requires the `browser` topic.

The window is `shared-browser.ts` (with pure launcher helpers in `browser-launch.ts`) in Tendriller's Desktop template, consuming `@chronolog/browser/viewer` and `@chronolog/browser/domain`.

### Pi Agent

**Pi Agent** runs in a terminal window. Its header shows one line: the model and whether it is ready, loading or needs setup. The gear (**Pi model settings**) holds the provider, endpoint URL, model name and tab-only bearer token; it opens by itself, with the next step, when Pi has no working model. In Desktop builds with CPU support, the model menu offers **LFM3-1.7B (CPU)**. Pi selects it automatically if WebGPU is missing or the browser cannot provide an adapter with half-precision support. You can also select CPU manually if GPU loading fails.

Choose **Load Model** in the settings to warm up before typing, or send a prompt to start loading. The first download is about 1.1 GB per backend. CPU uses Liquid AI’s Q4_K_M GGUF through llama.cpp in a WebAssembly worker. WebGPU uses the q4f16 ONNX model. Switching backends can require a second download. CPU inference can take a while, especially when Pi sends tool definitions and conversation history.

Local inference stays in your browser. In a shared window, the conversation and tool activity are still shared. Pi uses Ollama or another OpenAI-compatible endpoint only when you select that provider.

### Installed Wasm packages

An administrator installs a package under **Workspace apps** in the Apps drawer. The acting browser runs each metered step and submits it through Chronolog. See [Install portable Wasm apps](PORTABLE_APPS.md) and [collaboration without an app-specific adapter](GENERIC_INTERACTIONS.md).

### Freedoom as a process program

The engine also builds as an ordinary WASI program that runs as a Chronolog OS process. The page does not use it yet; the Emscripten build above is still what it runs.

```sh
node scripts/desktop-apps/doom-data.ts                       # the Freedoom data
node scripts/desktop-apps/doom-proc-build.ts                 # artifacts/desktop/freedoom-proc/freedoom.wasm (wasi-sdk 34.0)
node --test scripts/desktop-apps/doom-proc-verify.ts
```

Run it as `freedoom [--seats 2..4] [--map 1..32] [--skill 1..5]`, with `DOOM_WAD` naming the Freedoom Phase 2 WAD. It needs a terminal to wait for input in the OS, which it sets to no line editing and no echo. It speaks the live protocol, which any program that goes on by ticks can speak (`packages/wasm-os/src/live-lines.ts`). Each line of standard input runs some ticks and says what to tell of them:

```text
<tick> <count> <ask> <seat 0> <seat 1> [<seat 2> [<seat 3>]]
```

`tick` is how many ticks the game has run, so no line runs twice. `count` ticks follow, or none with 0, all with the same inputs. `ask` is `-`, or letters: a seat's number draws its view, `e` tells what happened in these ticks (sounds) and `d` gives the game's digest. Each seat is `forward,side,turn,weapon,fire,use`. Anything else there counts as no input, because it comes from a player and must not end the others' game. A line that is wrong in any other way ends the process with status 2 and a message, before it changes the game. One read takes all the input there is.

Standard output has one JSON line for each line that asks for something: `tick`, `digest` and `events` when asked for, and `players`. A drawn line presents a `chronolog-canvas/v1` frame: one 320×200 `rle1` bitmap with all 256 palette colors, and `step` (the tick). Frames of moving play measured 17 to 103 KB (median 64 KB). A process keeps its last frame through ticks that draw none.

In a process tree, three commands make such a process a shared game (`packages/wasm-os/src/live-tree.ts`): `openLive { pid, seats }` checks that it speaks the protocol, `seat { slot?, leave? }` takes or leaves a seat, and `live { from, runs, digest }` puts in the log what was played, which the log runs again and refuses if it comes to another game or others sit there by now. After that nothing else may write to the process's input. A seat whose holder did nothing for ten minutes is free to take.

The WAD is read once, into memory that nothing writes afterwards, and every wall texture is put together at start. In the verify script's two-seat play, an undrawn tic changes at most 46 pages of 4 KiB (13 of 64 KiB) and a drawn one at most 99 (17 of 64 KiB), out of 37.6 MB.

## Refresh packaged assets

The desktop ships its app bundles. Maintainers regenerate them from the Chronolog OS checkout beside Tendriller with Node 24, npm, curl, tar, unzip, CMake, Ninja, Perl and, for the puzzles and the Doom engine, Emscripten 4.0.20 (`emcc` on `PATH`, or `~/emsdk/emsdk_env.sh`, which the command sources).

```sh
npm run desktop-apps:build -- [ids…] [--tendriller ../tendriller]
```

With no ids it rebuilds every app: `life`, `notebook`, `excalidraw`, `chess`, `fifteen`, `puzzles`, `nethack`, `freedoom`, `doom` (`--list` shows where each goes). It runs the builders in `scripts/desktop-apps`, writes each bundle to the directory it belongs in, records what it was built from, and rewrites Tendriller's `docs/tutorial/templates/desktop/desktop-assets.mjs` from the files.

- **Two directories.** Bundles shipped in the kit (`fifteen`, `notebook`, `life`, and the generated modules) go to `docs/tutorial/templates/desktop`; the large ones (`chess`, `excalidraw`, `nethack`, the puzzles, Freedoom, Doom) go to `docs/tutorial/templates/desktop-assets` and are pinned by sha256 in the manifest. A build fails when a bundle was not rewritten where it belongs or was written to the other directory.
- **Provenance.** Each bundle JSON carries `source: { sha256, files, packages }` beside its `digest`: a hash of the app's modules (every relative import, with comments and layout ignored), the bridge, the Tendriller helpers and design CSS it inlines, and the locked package versions. `scripts/desktop-apps/registry.ts` lists the inputs of each app; an import it does not classify stops the hash.
- **Compile stages.** The puzzles, NetHack and Freedoom data are compiled or downloaded into `artifacts/desktop` once and reused while their own sources are unchanged, so a bridge or design change repacks in minutes. Pass `--force` to recompile. After the first run on an existing `artifacts/desktop`, `--adopt-artifacts` declares the old builds current (refused for any whose sources are newer than the artifact).
- **`--check`** builds nothing and names the bundles that are stale. Tendriller's `scripts/test/desktop-bundle-sources.test.mjs` runs the same check against the sibling checkout, and `desktop-assets.test.mjs` compares the manifest with the files.
- **`--manifest`** only rewrites the manifest.

Do not run a builder directly (`node scripts/desktop-apps/chess.ts`): its bundle then carries no record and the test names it. Review the upstream source, licenses and redistribution requirements before publication. Keep the staging tree in `artifacts/desktop` out of commits.

| App | What runs |
| --- | --- |
| Freedoom: 4-player co-op | Doomgeneric in a Wasm worker, independent views, 35 ticks a second, prediction and rollback |
| Puzzles | Forty upstream C games compiled with Emscripten |
| NetHack | NetHackWeb and the upstream NetHack 5.0 Wasm engine |
| Chess | Stockfish 19 lite single-threaded WebAssembly from the pinned stockfish.js release, cm-chessboard 8.15.8 and chess.js 1.4.0 |
| Excalidraw | `@excalidraw/excalidraw` 0.18.1 with React 19, bundled with its fonts from the lockfile in `scripts/desktop-apps/excalidraw` |

## Boundaries and history

Chronolog process windows have retained step history and checkpoint forks. GUI applications share their declared checkpoint state and actions. Their DOM, JavaScript runtime, GPU resources and event timing remain local to each renderer.

### Time travel

**History**, in the taskbar, opens one timeline for the whole computer: every accepted change to its files, windows, processes and journals is a moment, with who made it and when ("Ran rm -rf ~/project · Ada · 14.02"). Drag the slider, or press Alt+Shift+[ and Alt+Shift+] to step, and the Desktop shows the computer at that moment. Nothing runs again: the moment is read from the page's log. The moments load when History opens, and a moment's files and windows load when you stop on it.

While a moment is shown, a banner says so and the Desktop under it does not take input. Nothing you do there writes to the present. Every shared write is refused with `VIEWING_PAST`, except due process wake-ups and the clock of a shared game others are playing. **Back to now** (or Escape) returns. The address holds the moment's link while it is shown.

From a moment:

- **Files then** lists the drive as it was. Choose a file to read its start. **Restore this file** or **Restore this folder** writes it back to the present in one operation. If something at that path changed since then, the Desktop asks: **Keep both** puts the earlier version beside the newer one as `name (restored 14.02).ext`, **Replace** writes over it. A restore never overwrites a change made after it was planned; it fails instead and you try again. Two people restoring the same moment write it once.
- **Windows then** shows each window at that moment: its last saved point, a process's step and screen, or that it opened later.
- **Compare with now** lists the files, windows and processes that differ between then and now: those only then, those only now, and those on both sides but different. Each row opens on the sides that have it.
- **Fork from here** makes a fork of the whole computer as it was at that moment (see below). Signed-in visitors can then choose **Make it a separate page**.
- **Copy link** copies the moment's link (`#/?t=<moment>`).

**Forks**, in the History bar, lists the forks of this computer, whoever made them, and **Fork this computer now** makes one. A fork is a copy of the whole computer, its files, windows and processes, on a shared branch of the page's log. It is made at once, without an account, and changes nothing here. The page records its name, who made it and when, so anyone who can read the page can open it. A member keeps up to eight forks, a guest two, and a page sixteen; when they are used up, discard one first. For each fork:

- **Files** lists its drive. **Bring this file to now** or **Bring this folder to now** copies it into the present, with the same Keep both and Replace choices as Restore.
- **Compare with main** lists what differs between the fork and the present, and **Compare** does the same with another fork. Each row opens on the sides that have it.
- **Copy link** copies the fork's link (`#/?k=<fork>`, with `&f=<path>` from **Files** for a file in it). Opening the link shows the fork's files.
- **Discard** removes the fork from the list. Only whoever made it, or an administrator, can.

A link to a discarded fork says so and shows the computer as it is now.

The page's Chronolog must read the past (`readViewAt`) for **Files then**, **Restore**, **Compare** and **Fork from here**. Until it does, the timeline still lists every moment and each window shows what it kept of it. **Files then** says "Files at this moment need a newer Chronolog".

`@chronolog/wasm-os/timeline` holds the same operations for programs: `machineMoments`, `openPast`, `planRestore`, `restoreFromPast` and `diffMachines`.

### What each window can restore

| Application | Checkpoint boundary | Restored state |
| --- | --- | --- |
| Fifteen and the 40-game collection | Accepted actions at the common C frontend, after control returns to JavaScript | Linear memory, typed mutable Wasm globals, drawing surfaces, timers and UI controls |
| NetHack | Shared windows save after idle input at a dungeon prompt. Use Save in a private window. | Native dungeon save and settings. The engine reopens the save to continue. Its normal save semantics apply. |
| Excalidraw | A settled scene: no pointer down and two equal readings of the canonical scene | Elements, referenced image files and the canvas background. Selection, zoom, scroll and open menus stay in each window. |
| Freedoom engine | Between tics. `engine.save()` and `engine.restore(bytes)` | Linear memory, typed mutable Wasm globals and the open WAD descriptor for two to four seats. The WAD is named by its SHA-256 digest, not copied. Only nonzero pages are kept, about 6.8 MiB, 2.2 to 2.7 MiB gzipped, because Doom's zone has a fixed size. |

For the Wasm path, `emport/wasm.ts` exports numeric mutable globals at build time and copies the heap and global values at a safe point. It assumes a fixed function table, an idle stack and a host adapter that can restore every relevant resource. All puzzle titles share one adapter. Arbitrary browser windows with live workers, network requests or GPU objects need separate support.

### Port an Emscripten app

`scripts/desktop-apps/emport.ts` checks whether an Emscripten build can be checkpointed and packs it as a Desktop window.

```sh
node scripts/desktop-apps/emport.ts check app.wasm app.js --adapter sdl2
node scripts/desktop-apps/emport.ts wrap app.wasm app.js app.json --adapter sdl2 --title App --width 640 --height 480
```

The check lists every import with its category and prints a verdict. It exits 0 for `convertible`, 2 for `guarded` and 1 for `not convertible`. A guarded module has imports that stop the program if called, for example WebGL in an app that might only use it in one mode. Pass `--allow-traps` to wrap it anyway. Imported memory, tables or globals (threads, dynamic linking), shared or 64-bit memory and Asyncify cannot be wrapped. Wrap needs `-sMODULARIZE=1 -sEXPORT_ES6=1`, the separate `.wasm` file and, for apps that use files, `-sEXPORTED_RUNTIME_METHODS=FS`.

The capture in `emport/capture.ts` takes over the module's imports through `Module.instantiateWasm`:

| Category | Behavior in a capture |
| --- | --- |
| Clock and time zone | Frame number times the frame length, plus a small step per read so busy waits end. UTC. |
| Randomness | `random_get`, `getentropy`, `emscripten_random` and `/dev/urandom` read a seeded generator saved in the checkpoint. |
| Environment | Emscripten's default variables with `LANG=C.UTF-8`, the adapter's entries and fixed arguments. |
| Main loop and timers | Recorded, then run only by `frame()`: due timers, tape events, animation frames, then the main loop. |
| HTML5 input | Handlers are recorded. Tape events (`keydown`, `keyup`, `text`, `mousedown`, `mouseup`, `mousemove`, `click`, `dblclick`, `wheel`, `focus`, `blur`) are written into Emscripten's event structs. |
| Files | Emscripten's MEMFS. The checkpoint holds the tree, open descriptors, working directory and inode numbers. Input files are read-only and saved by digest. `stat` times read as zero. |
| Inline JavaScript | Each `EM_ASM` block is classified from the glue. Only pure and drawing blocks run. |
| Everything else | Kept when deterministic, otherwise replaced by a trap that names the import. |

A checkpoint is the nonzero linear memory pages, the exported mutable globals, the logical host state, the files and each adapter's state. `save()` returns bytes, `restore(bytes)` checks the build and every field before it changes the instance, and `stateDigest()` is the SHA-256 of `save()`. The input tape records each frame's events, so a fresh instance that replays the tape reaches the same digest. `emport/process.ts` opens such instances for `replayableProcess` experiments; their cost counts frames, not instructions.

A runtime-family adapter supplies its environment entries, Module options such as the canvas, the imports it owns, `save` and `restore` for its host state and `frame()` for the presented picture. A build-time profile names the same imports, the imports its configuration never reaches and a rule for inline JavaScript. The SDL2 adapter (`emport/sdl2.ts`) answers canvas and window queries from its own canvas, refuses WebGL so SDL keeps its software renderer, sets `SDL_AUDIODRIVER=dummy` and records the last `putImageData` frame.

Limits: a restore into an instance whose memory has already grown larger keeps the extra zero pages, so later saves from it are larger than those of an instance that never grew. Rendering and digest reads leave presentation data in memory, so two players' saves of the same tic can differ; compare their engine digests instead. Console output is not checkpointed. The SDL2 adapter has not yet run a real SDL2 build.

The Desktop owns the timeline. Each document sends a private MessagePort with a per-frame nonce. The parent checks its source, origin and nonce. The bundled app runs in an opaque sandbox. Restore starts a hidden instance and keeps the original until the candidate reports success. A fork owns an independent copy of the selected point. In a private window, editing after a rewind appends a new point and retains later points until eviction. Resume opens the latest saved point. Wait for the save indicator to clear before closing.

### Concurrent edits and recovery

For shared GUI edits, Desktop saves an independent copy in this browser before submitting the guarded shared write. A settled acceptance clears the recovery copy. A refusal, interrupted connection or pending receipt keeps it in the **Recent** list of the Apps drawer. **Open recovered copy** opens the exact saved state in a focused private window. If this browser cannot save the recovery, Desktop keeps the edited window open and shows the storage error.

The generic reconciler in the Tendriller kit combines disjoint changes. For a PNG image on a single frame with unchanged dimensions it compares whole RGBA pixels and can combine disjoint strokes or identical changes. It combines disjoint text changes and merges independent JSON project fields. Structural changes such as reordered layers or files with unstable paths require a separate copy. The recovered copy retains its exact original state.

A document built with a format lens (`format-lens.mjs` in the kit) names its keyed collections inside the checkpoint, for example Excalidraw's elements by `id`, ordered by their fractional `index` and stamped by `version`. The reconciler merges such a document item by item: additions and deletions on one side apply, edits to different fields of one item combine, set fields such as `boundElements` merge as sets, and two inserts at the same place get fresh order keys. Two edits that touch different items commute without running either. For shared items both orders are applied to the data and compared. A different result, or an edit to a deleted item, is a conflict and follows the recovery path above. The merged checkpoint is reopened in a hidden copy of the app and must save back unchanged before it is shared.

**Merge into shared** in the recovery drawer can reconcile a saved branch after reopening. It uses the original checkpoint as the common ancestor and submits against the current shared head. Overlapping edits, a different build, an unavailable ancestor or incompatible document structure leave both versions intact. **Undo my edit** submits a compensating change for the latest eligible edit accepted from the current tab. If a newer edit changed the same values, the undo is refused. These checks cover saved document state and cannot infer dependencies such as the region a flood fill read.

After each replayed action, Desktop compares a few successor actions on two disposable copies: one that replayed the action and one that opened the saved checkpoint. Fifteen checks Undo, Redo and refusal of an invalid tile. The other puzzles check Undo and Redo. NetHack waits one turn. A control document replays up to three of its recorded control inputs. An expected refusal must leave the observation unchanged. History shows the checks or the first discrepancy and retains the original checkpoint. The checks cover the declared observation and these finite actions. [Replaying a process on a disposable copy](GENERIC_INTERACTIONS.md#replaying-a-process-on-a-disposable-copy) describes the comparison driver.

IndexedDB holds up to 24 private copies and eight shared recovery copies per page. Each copy is limited to 48 points or 64 MiB after compression, with each input at most 32 MiB. Browser writes update the payload and branch together and reject stale heads. Reopen checks the app build, byte length and SHA-256 digest. The **Recent** list can delete a closed copy's Desktop history. This does not clear an upstream app's own databases. Browser storage eviction or a build change can make saves unavailable. Keep important work separately.

## Browser checks

Run `checkActionHistory(page, screenshotPath)` from [browser-check.ts](../scripts/desktop-apps/browser-check.ts) with Playwright Chromium on a clean Desktop at 1440 × 940. It exercises three verified moves, interrupted playback, rewind, link replay in a clean browser context and a fork. The check writes a replay URL to the browser clipboard. `checkProjectEdits()` loads the sibling template modules to exercise exact and rejected edits.

The Desktop template lives under `docs/tutorial/templates/desktop` in Tendriller. Run `checkSharedGui(a,b,screenshot)` in two separately signed-in Playwright contexts on a fresh page. The check covers moves from both authors, fork visibility and reload. `checkBuiltin(page,screenshot)` deliberately damages an older point of a local test fork and verifies the live board survives. Pass the Playwright browser to `checkPuzzleCollection(browser)` for the upstream adapter checks.

The focused Node tests in `scripts/test/gui-runtime.test.mjs` cover conflicting pixels, guarded text and field changes, a missing common ancestor, a difference in a successor, a refusal that changed state, and final settlement that disagrees with a provisional result.

Run the portable contract checks on Node 24 with the following command.

```sh
node scripts/test-strict.ts tests/desktop-apps.test.ts
```
