# Private Browser Terminal

A private, OIDC-protected development terminal that runs in your browser. A provider-authorized
operator uses persistent shells powered by xterm.js and `node-pty`, with Node.js 24, GitHub tooling,
a Chromium automation CLI, and a persistent workspace.

The browser connects to Express through an authenticated, same-origin WebSocket. Each named shell
is a process-local PTY whose output is also retained in a bounded headless xterm for reconnect
snapshots. Browser disconnects do not own or stop the shell.

> **Security warning:** This terminal can run arbitrary commands inside its application container.
> Protect it with HTTPS, a securely configured identity provider, and restricted network access.
> Nested rootless Podman requires relaxed seccomp, AppArmor, and system-path policies plus access
> to `/dev/fuse` and `/dev/net/tun`.
> It uses a single host UID and does not provide a shell or container socket on the Coolify host.

## Authentication Setup

The terminal uses OIDC Authorization Code with PKCE for interactive login; provider policy is
the sole admission control.
After a successful callback, it creates a bounded server-side session and keeps only the ID
token for logout.

- Public Client: Off
- Callback URL: `/auth/callback`
- Logout Callback URL: `/`

Authentication variables are required and documented under
[Set environment variables](#2-set-environment-variables).

## Coolify Deployment

### 1. Create the application

Connect this repository to a Coolify application with:

- **Build Pack:** Dockerfile
- **Base Directory:** `/`
- **Dockerfile Location:** `/Dockerfile`
- **Replicas:** `1`
- **Custom Docker Options:**
  `--device /dev/fuse --device /dev/net/tun --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined`

Keep the Build Pack on Dockerfile rather than Railpack: the image depends on the CentOS toolchain
that only the Dockerfile installs. Remove any old `RAILPACK_*`, install, or build-command
overrides; the deployment needs no pre- or post-deployment command.

The image is built from the current CentOS Stream 10 base. Each rebuild applies the maintained DNF
updates and installs Node.js 24 (with its full ICU locale data) from the current LTS stream plus the
native development toolchain, Chromium, and Podman 6 or newer. Node 24 is retained because it is the current LTS line, not as a
permanent compatibility pin. Application dependencies remain exactly locked for reproducible
images and are advanced when compatible stable releases are available. Nix is not installed.
Railpack is included only as a terminal CLI for working on other projects.

The image also bundles the checksum-verified NVIDIA Parakeet TDT 0.6B v3 speech-recognition model
(about 650 MB) for local voice dictation. Dictation needs no external service or credentials. While
it is in use, its helper process occupies roughly 0.85–1.3 GB of memory; it uses none when idle.

CentOS Stream 10's x86_64 image requires an x86-64-v3 CPU. Confirm that an x86_64 Coolify host
meets that baseline before deploying; this restriction does not apply to an Arm64 deployment.

Before deploying, prepare the Coolify host:

```bash
sudo modprobe fuse
sudo modprobe tun
test -c /dev/fuse
test -c /dev/net/tun
```

Persist the `fuse` and `tun` modules through the host's module-loading configuration if either is
not loaded after reboots. Do not replace the listed Custom Docker Options with `--privileged`, add
`SYS_ADMIN`, or mount the host Docker or Podman socket into this application.

### 2. Set environment variables

Required:

- `OIDC_ISSUER_URL` — exact, non-secret discovery issuer URL.
- `OIDC_CLIENT_ID` — non-secret confidential-client identifier.
- `OIDC_CLIENT_SECRET` — confidential-client secret.
- `SESSION_SECRET` — unique random string of at least 32 characters.
- `PUBLIC_ORIGIN` — browser-facing HTTP(S) origin, for example
  `https://terminal.kaufmann.dev`. Include the scheme and any non-default port, with no path.

Optional:

- `NODE_ENV` — defaults to `production`.
- `TERMINAL_WORKDIR` — defaults to `/code`, where new terminal sessions start.
- `TERMINAL_HOME` — defaults to `TERMINAL_WORKDIR`; controls `~` and persisted tool state.
- `UPLOAD_LIMIT_MIB` — maximum size of each uploaded file in MiB, a positive whole number;
  defaults to `100`.

`NODE_ENV`, `PORT`, `HOST`, `PUBLIC_ORIGIN`, `TRUST_PROXY`, `UPLOAD_LIMIT_MIB`, `SOURCE_COMMIT`, and
Coolify's `COOLIFY_*` deployment metadata configure only the web-terminal server. They are removed
from terminal sessions, scheduled jobs, and chezmoi so they do not change how projects run in the
terminal behave.

Coolify supplies `PORT` automatically. Do not set a fixed application port.
If you override it outside Coolify, use port 1024 or higher because the application runs as a
non-root user.

Keep `OIDC_CLIENT_SECRET` and `SESSION_SECRET` secret. Copy the generated
client ID, client secret, and exact discovery issuer into the corresponding variables without
exposing their values. Remove
`OIDC_ALLOWED_SUBJECT` from existing deployments; it is no longer supported.

### 3. Mount persistent storage

Add one Coolify persistent volume:

- **Name:** any descriptive name, such as `web-terminal-code`.
- **Source Path:** leave empty for a named volume.
- **Destination Path:** `/code`.

With the default settings, `/code` is both the workspace and terminal home. Projects, dotfiles,
Git and SSH configuration, `gh` login, Homebrew packages, user-installed tool state, chezmoi state, and optional
agent-browser profiles survive redeploys in this volume. Rootless Podman images, volumes, and
registry credentials are also stored there.

If you use different terminal paths, mount persistent storage over all of them and set
`TERMINAL_WORKDIR` and `TERMINAL_HOME` to absolute paths.

On the first deployment of this version, startup recursively changes the configured terminal paths
to UID/GID 1000 and writes a migration marker. Later starts do not repeat that ownership walk.

The first deployment of the Podman 6 image starts from a clean nested-container store. Before
Podman inspects persistent state, startup removes all legacy Podman containers, images, volumes,
runtime data, and custom networks, then writes
`~/.local/state/web-terminal/podman6-storage-reset-v1`. Registry credentials and every non-Podman
file under `/code` are preserved. An interrupted reset is retried on the next start; after the
marker is written, later Podman 6 state survives redeploys normally.

### 4. Deploy

Deploy, open the assigned domain, and follow the OIDC sign-in link. The image build installs all
included programs from current CentOS Stream 10 packages or the repository lockfiles on every
deployment; tool credentials and personal state remain on `/code`.

Check `https://your-domain.example/health` to confirm the application is responding. The reverse
proxy must preserve WebSocket upgrades. Uploads are sent in chunks of at most 8 MiB, so any proxy or CDN body-size limit must allow
8 MiB requests to `/api/uploads`, and request timeouts must accommodate one chunk over slower
connections.
Configure these in the Coolify proxy or upstream CDN when applicable. `PUBLIC_ORIGIN` must exactly
match the origin shown in the browser address bar. Startup deliberately fails before listening if
`/dev/fuse`, `/dev/net/tun`,
user namespaces, or the rootless Podman configuration is unavailable.

## Included Commands

The terminal includes:

- Node.js 24 (the current LTS line), npm, npx, and pnpm 11.18.0
- `agent-browser` 0.33.1 with headless Chromium and native Fontconfig
- `xwfb-run` with Cage for isolated Xwayland displays, plus xdotool 4.20260303.1 for controlling
  X11 clients inside those displays
- rootless Podman 6 or newer with Netavark, Aardvark DNS, Pasta, rootlessport, and fuse-overlayfs
- Python 3 with PyYAML, plus uv for Python projects
- Homebrew for user-installed development tools
- Poppler utilities (`pdftoppm`, `pdftotext`) for rendering and extracting PDFs
- Railpack 0.43.0 for inspecting the Coolify build plans of other projects
- `gh`, Git, SSH, and `git-filter-repo`
- `chezmoi`, `micro`, `bat`, `openssl`, `fzf`, `rg`, `fd`, `jq`, `yq`, and common archive/build tools
- focused process, network, and DNS diagnostics

The browser terminal PATH starts with `~/.local/bin` and `/app/node_modules/.bin`, includes
`/usr/local/bin` for the Node command links, and preserves the native CentOS image PATH.
npm's global prefix is `~/.local`. Tools installed in the persistent terminal home survive
redeployments.

The container sets up Homebrew as the terminal user in `$TERMINAL_HOME/.linuxbrew` on first
startup. The same volume holds Brew and its packages. New terminal sessions and scheduled
jobs can find Brew and the tools it installs on PATH, after the image commands. The first
installation needs access to GitHub and Homebrew's package registry. The resolved prefix must
fit Homebrew's Linux limit of 26 bytes.

Railpack can generate and inspect build plans for other projects with `railpack plan` and
`railpack info`; `railpack build` also needs a reachable BuildKit daemon (`BUILDKIT_HOST`), which
the image does not provide. This application itself is built by its Dockerfile and has no Nix
runtime.

Nested Podman uses `fuse-overlayfs`, persistent storage below `TERMINAL_HOME`, Buildah chroot
isolation, SQLite state, and a single UID mapping. Files owned by different users inside a nested
image are stored as UID 1000 outside its user namespace. This avoids `SYS_ADMIN` and subordinate-ID
mappings, but images that require distinct persisted owners may not work. Pasta creates the outer
rootless network namespace; Netavark and Aardvark configure bridge networking, NAT, and DNS within
it, while rootlessport publishes unprivileged host ports. Native default networking and
Docker-compatible clients that explicitly request `bridge` use this stack. Startup exposes
Podman's rootless Docker-compatible API at `$XDG_RUNTIME_DIR/podman/podman.sock` and sets
`DOCKER_HOST` for every terminal session, so compatible clients discover it without systemd socket
activation. `slirp4netns` is not installed or required.

CentOS's automatic RHEL subscription bind mounts are disabled for nested containers. This terminal
does not consume host subscription data, and those implicit `/run/secrets` mounts are incompatible
with single-UID storage. Podman's explicit `--secret` feature remains available.

Inner cgroups are disabled because Coolify does not delegate a writable cgroup tree, so nested
`--memory`, `--cpus`, cgroup-parent options, privileged containers, and host port mappings below
1024 are unsupported.

## First Use

The first container start initializes and applies
[`kaufmann-dev/dotfiles`](https://github.com/kaufmann-dev/dotfiles). Later starts pull and apply
updates. Startup applies the managed dotfiles state non-interactively, so a conflicting managed
file such as `~/.codex/config.toml` is replaced instead of blocking the container for input. If
GitHub is temporarily unavailable, the last local dotfiles state is applied instead.

To use the GitHub CLI, run `gh auth login`. Install your preferred coding and Git tools in the
persistent terminal home and authenticate them as needed. Use `brew install` for Homebrew
formulae, `npm install --global` for npm tools, and `uv tool install` for Python CLIs. For test
runners such as Vitest, use the version declared by each project.

Agent-browser runs headlessly by default, and every managed terminal
receives the native `/etc/fonts` Fontconfig configuration automatically, so ordinary unprefixed
`agent-browser open`, `snapshot`, and `close` commands work. Use persistent profile or state
options only when a task needs browser login state to survive.

For an X11-only GUI command, start it with `xwfb-run`; the wrapper creates a dedicated headless
Cage/Xwayland session. xdotool can automate X11 clients launched in that session. It cannot inspect
or control unrelated native Wayland windows.

## Everyday Use

- The first visit opens a session automatically. **New session** opens another with one click;
  sessions are never named, and the page URL carries a generated session ID. Each sidebar row is
  labeled automatically: while a program that sets a terminal title is in the foreground, the row
  shows that title (Claude Code titles it after the conversation topic); otherwise it shows the
  working-directory folder, such as `app`. The second line shows the foreground program and its
  working directory, such as `claude · ~/projects/app`. Labels refresh every 15 seconds and when
  the window regains focus, and rows stay in creation order. Desktop uses
  a full-height terminal beside the sidebar, with no top bar. Desktop and mobile share the sidebar session controls and
  Logout button; mobile opens the sidebar with the menu button and closes it by tapping outside.
  Session actions show errors beside the creation form; routine progress and success messages
  are omitted. The sidebar ends with the icon buttons **Files**, **Scheduled jobs**, and the theme
  switch; on desktop the camera, microphone, and **Cancel dictation** buttons follow.
  Dialogs close with **Close**, Escape, or a click outside them, except that a click outside does not
  close a job that is being created or edited.
- The sun or moon button in the sidebar switches between the dark theme, which is the default, and the
  light theme of the whole app, including the terminal. Text that a program prints in colors made for a
  dark background is corrected until it is readable. Programs that are already running may keep other
  colors of their own; start a new session or change the program's theme (`/theme` in Claude Code). The
  choice is kept per browser in a cookie. Open tables follow when their tab gets focus, and open Markdown
  documents when they are reloaded.
- The application and every terminal session run as the fixed non-root UID/GID 1000. Use rootless
  Podman for container builds; `sudo` and host-level container access are intentionally absent.
- Closing the page, losing the connection, refreshing, or clicking **Logout** detaches the browser.
  Commands, Codex jobs, and other processes keep running in the application-managed PTY.
- Login sessions expire after 24 hours without accepted interactive activity and always expire
  seven days after the original OIDC login. Terminal-page navigation, session creation/deletion,
  clipboard-image and photo uploads, accepted file-upload chunks, JSONL table saves, accepted
  transcription submissions, scheduled-job changes and manual runs, and accepted terminal input or
  paste extend the idle deadline. Folder browsing, opening and downloading files and folders, upload progress, job list and log
  viewing, schedule previews,
  polling, voice availability checks, transcription processing, CSRF
  retrieval, WebSocket reconnect/resize/heartbeat traffic, PTY output, static assets, health checks,
  pushed updates, and merely leaving a tab open do not.
- **Logout** destroys the local session and its retained ID token before navigating to the
  provider's RP-Initiated Logout endpoint. It may end provider-wide SSO when that is the provider's
  policy. Idle or absolute expiry destroys only the local session; the next access starts a new
  OIDC authorization flow.
- Reconnecting restores up to 10,000 retained scrollback lines plus the current screen. Hidden
  pages detach from live output so returning to the page restores the latest snapshot instead of
  replaying backgrounded terminal frames. Regaining browser connectivity immediately retries any
  pending reconnect backoff.
- xterm.js handles wheel scrolling directly. Its compact line height keeps adjacent rows of block
  glyphs continuous. There is no tmux copy mode or Codex-specific wheel routing.
- At widths of 720px or less, the terminal uses 12px text and follows the browser chrome with
  `100dvh` without shrinking when the software keyboard opens; its lower rows may therefore sit
  behind the keyboard. If Safari pans the visual viewport during or after keyboard focus, the
  control grid follows that top offset without moving or resizing the terminal. An always-visible
  input row sits above 16 controls in two non-scrolling rows of eight equal-width buttons. The camera,
  microphone, and **Cancel dictation** (×) buttons each match one button column, with dictation
  status spanning the five columns between the microphone and ×.
  All three rows are 44px high in an edge-to-edge grid with 1px internal dividers and a bottom
  border, without individual button borders or outer padding. The first button in the second
  row opens the session sidebar, where Logout appears while the sidebar is open. The remaining
  buttons provide one-shot `Ctrl`/`Shift`/`Alt` modifiers, adaptive text-or-image paste, `Esc`,
  `Tab`, `Enter`, consistent SVG arrow keys, `Home`, `End`, `PgUp`, and `PgDn`. Arming Ctrl or Alt
  opens or reopens the software keyboard, including when combined with Shift. Shift
  toggles without opening or closing the keyboard, and toggling an armed Ctrl or Alt off likewise
  preserves the keyboard's current visibility. Consuming a modifier clears all armed modifiers
  and closes the keyboard. Every
  physical touch activates its control exactly once,
  while intentional repeated taps remain repeatable. Momentary controls briefly blink after a
  successful activation; modifier controls instead retain their armed styling. The other controls
  leave terminal focus unchanged and never summon the keyboard. Toolbar-managed keyboard
  transitions do not send focus reports to terminal applications. A stationary tap on a ready
  terminal opens or reopens the software keyboard on the first tap. A one-finger vertical drag
  scrolls xterm's retained normal-screen history directly, without momentum. In alternate-screen
  or mouse-tracking programs such as Codex and Claude Code, the drag is passed to xterm.js as
  one-line wheel input instead, so it scrolls exactly as a desktop wheel does; pinch-to-zoom
  remains available.
- The microphone button starts dictation; while recording it becomes a red stop button. The browser
  converts the recording to 16 kHz mono WAV, and the server transcribes it locally with NVIDIA
  Parakeet TDT 0.6B v3 through sherpa-onnx, then inserts cleaned text once into the terminal where
  recording began. Press **Enter** yourself to execute. Parakeet detects the language among 25
  European languages, including German and English, and adds punctuation; filler words are
  transcribed as spoken. Line breaks and tabs become spaces and terminal control characters are
  removed. There is no transcript editor. Empty results show “No speech detected”.
- Voice controls sit at the bottom of the desktop sidebar and in the mobile input row. They require a connected
  terminal, HTTPS (or a secure localhost context), browser microphone permission, MediaRecorder,
  Web Audio decoding, and the bundled voice model. WebM/Opus, MP4/AAC, MP4, or Ogg/Opus is recorded
  as the browser supports. Controls preserve the software keyboard's visibility and ignore armed modifiers.
  The **×** button discards recording or transcription. Hiding/leaving the page, logging out, changing
  sessions, or disconnecting cancels pending work and releases the microphone; results never
  replay after reconnecting.
- Recordings automatically stop and submit at five minutes; recordings over 10 MiB are discarded.
  Only one transcription per login session may run at a time, and the server decodes one recording
  at a time, with a 60-second timeout and no automatic retries. The model loads in a helper process
  on the first dictation (about two seconds) and stays loaded until ten minutes pass without
  dictation; the helper then exits and releases its memory. Audio is split into segments of at most
  30 seconds, cut at quiet points, so memory stays near 1 GB for any length. Audio never leaves the
  server, and Web Terminal keeps it in memory only for the operation; it does not save recordings or
  log transcripts. Worker failures are logged without audio or transcript content.
- Selecting terminal text copies it to the browser clipboard automatically and displays a brief
  confirmation. Programs that draw their own mouse selection, such as Codex and Claude Code, copy
  through OSC 52; the browser applies those clipboard writes and ignores OSC 52 clipboard read
  queries. Use `Ctrl+V` to paste text or an image; `Ctrl+Shift+V` remains text-only. Pasting
  a PNG, JPEG, or WebP image up to 10 MiB uploads it to
  `$TERMINAL_HOME/.cache/web-terminal/clipboard-images` and inserts its absolute path into the
  terminal; images older than 24 hours are pruned at startup and on later image uploads. Because
  physical-keyboard `Ctrl+V` is reserved for browser paste, that chord is not sent to the terminal
  as the `^V` control character; the one-shot on-screen Ctrl modifier remains available for sending
  `^V`.
- The camera button, beside the microphone, opens the rear camera on phones and tablets; desktop
  browsers open an image file picker instead. The browser decodes the photo upright, scales it to
  at most 2048 pixels on its long edge, and re-encodes it as JPEG, which drops metadata such as GPS
  location. It is stored like a pasted image and its absolute path is inserted once into the
  terminal where the button was pressed. If leaving for the camera app disconnected the terminal,
  the path is inserted after it reconnects, for up to 30 seconds. Nothing is executed; press
  **Enter** yourself.
- **Files** (the folder button) is in the session sidebar on desktop and mobile and shows the upload
  progress while files transfer. Each time it opens, it starts in
  the active terminal's current working directory. If that folder is unavailable or no session
  is selected, it opens at `TERMINAL_WORKDIR`. Reopening during an upload shows the upload's
  destination. You can browse the whole filesystem with the permissions of the server user.
  The **Location** bar shows clickable breadcrumbs from `/`, and the list shows the folder's
  subfolders and files with their size and modification date. Click a folder to open it or `..`
  to go up one level. A filter appears when a folder has more than eight entries. The pencil
  button opens a text field that accepts absolute paths and paths relative to `TERMINAL_WORKDIR`.
  Press Enter to open the folder or Escape to return to the breadcrumbs. The eye button in the
  **Location** bar shows hidden files and directories (names starting with `.`) until the page
  reloads. Symlinks are omitted from the list. To open a directory symlink, type its path.
  File previews and downloads require regular files.
- Click a file to open it in a new browser tab. Markdown files (`.md` and `.markdown`) open in
  a reader with **View source** and **Download**. Previews support UTF-8 documents up to 512 KiB,
  including headings, section links, tables, code blocks, and local images. Relative references
  start in the document's folder, and paths starting with `/` start at the filesystem root.
  Embedded HTML appears as text, and remote images appear as their alt text.
- JSONL files (`.jsonl`, one JSON object per line, up to 5 MiB) open as an editable table. Columns
  are the objects' keys, and each is shown by what it holds: numbers with aligned decimals, dates
  as `31.12.2026`, checkboxes for `true` and `false`, tags for lists of text, and colored tags for short text that
  repeats, such as a status. This never changes what is stored. Click a header to sort ascending,
  descending, then in file order again; its **⋮** menu also renames, inserts, fits, and deletes
  columns. Drag a header's edge to resize a column, or double-click it to fit the content. **Wrap
  text** shows long text on several lines. Column widths and display choices are kept in the browser.
- The search box covers all columns, and the row under the headers filters single columns: tags and
  checkboxes offer their values, and other fields match text anywhere in the cell or compare with
  `=`, `!=`, `>`, `>=`, `<`, and `<=`, which also work for dates such as `31.12.2026`, months such as
  `12.2026`, and years. `=` alone finds empty cells. The **Filters** button shows or hides that row. Sorting and filtering never change the
  file. The bar at the bottom shows the number of rows and, for a selected number cell, the sum and
  average of its column over the rows shown. Lines that are not JSON objects stay in the file but are
  not shown.
- Select a table cell and click it again, press Enter, or start typing to edit it. Enter saves and
  moves down, Tab moves right, Shift+Enter adds a line break, Escape cancels, and Delete clears the
  cell. Repeating text offers its existing values and lists comma-separated text. Dates are typed
  as day, month, and year or picked from the calendar (Alt+Down), and stored as `2026-12-31` so that
  they sort by time; a date typed into an empty column is stored the same way. Text cells keep text; in other cells, numbers, `true`, `false`, and JSON objects and arrays
  are recognized, and an emptied cell becomes `null`. Copy, cut, and paste work on the selected cell.
  **Add row** is below the last row, and **+** after the last header adds a column. A row number or a
  right-click (Shift+F10) opens a menu to insert, duplicate, or delete rows.
- Every table change is saved at once, and only edited lines are rewritten. **Undo** (Ctrl/Cmd+Z) and
  **Redo** (Ctrl/Cmd+Shift+Z) cover changes made since the file was loaded. Returning to the tab loads
  changes made by other programs. If the file changed on disk before a save, the save is refused and
  **Load current version** shows the new content.
- Markdown files have a blue document icon and JSONL files a green table icon in the file list.
- The browser's own viewer displays PNG, JPEG, GIF, WebP, AVIF, SVG, BMP, and ICO images, PDFs,
  MP3, M4A, WAV, Ogg, Opus, and FLAC audio, and MP4, M4V, MOV, and WebM video. Source code, logs,
  JSON, HTML, and other UTF-8 files open as plain text. Files the browser cannot display are
  downloaded instead. The download arrow on each row saves the original file with no size limit.
- Folders download as ZIP files: use the download arrow on a folder row, or the arrow at the end of
  the **Location** bar for the folder being viewed. `images` downloads as `images.zip`, which
  extracts to a single `images` folder with every subfolder, including empty ones, and keeps
  modification times and executable bits. The archive holds what the list shows: hidden files and
  folders are included at every depth only while the eye button shows them. Symlinks, pipes, and
  other special files are left out. The ZIP is built while it downloads, so it starts at once and
  has no size limit; the browser shows the bytes received rather than a percentage. Images, audio,
  video, and existing archives are stored as-is, and other files are compressed. If a file cannot
  be read during the download, the browser reports the download as failed instead of saving an
  incomplete archive.
- To upload, drop files on the dashed **Upload to this folder** area or click it (**Choose files**
  on mobile), then click **Upload N files**; they are saved into the folder being viewed and the
  list refreshes when the transfer finishes. Folders outside the workspace accept uploads only
  where the server user can write. Desktop users can also drop files onto the terminal
  to open the dialog.
- Files of any type, including empty files, can be uploaded up to **100 MiB each** by default
  (`UPLOAD_LIMIT_MIB`). Files transfer one at a time in chunks of up to 8 MiB; a newer chunk from the
  same login replaces an older one still in progress. The dialog shows progress confirmed by the
  server and saved paths; closing it or switching terminals does not stop uploads. Uploads never
  insert terminal input. A filename conflict fails that file without overwriting anything; edit its
  filename and click **Retry**. Successful files remain saved if another file fails. **Dismiss**
  only removes the result from the dialog. **Cancel remaining** stops the active transfer and queued
  files.
- Uploads resume instead of starting over. Received bytes are kept in a hidden
  `.web-terminal-upload-*.part` file in the destination folder, identified by the file's name, size,
  and modification time. A transfer with no progress for 30 seconds, a lost connection, or a gateway
  error retries automatically with increasing delays and continues where the server stopped; after
  six failed attempts without progress the file fails and **Retry** resumes it. After a page reload,
  logout, session expiry, or redeployment, choosing the same file for the same folder resumes it.
  Removing an unfinished file from the dialog deletes its partial, and partials untouched for 24
  hours are deleted when another upload starts in that folder. If a connection fails after the
  server saved a file, check the destination before retrying.
- Uploaded files remain until manually deleted and survive redeployment only on a mounted persistent
  volume. Folder uploads, folder creation, deleting or renaming files, editing files
  other than JSONL tables, and automatic archive extraction are not provided; use the terminal, and
  upload a ZIP file when needed.
- **Scheduled jobs** (the calendar button) is next to **Files** in the session sidebar and manages
  scheduled background commands.
  The list shows each job's schedule in words (for example "Weekdays at 09:00 · Europe/Vienna"),
  when it runs next, when it last ran, and its last result, with a **Run** or **Stop** button.
  Click a job to open its details: the command, schedule and raw cron expression, next run,
  timeout, the actions **Run now**/**Stop**, **Pause**/**Resume**, **Edit**, and **Delete**, and its
  recent runs. Expand a run to see its output, which follows along while the run is active.
- **New job** asks for a name, a Bash command, a five-field cron expression (`minute hour
  day-of-month month day-of-week`, or `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`), an
  IANA timezone that defaults to the browser's, and an optional timeout in minutes. Presets fill
  common schedules, and the editor describes the schedule and previews the next five run times in
  the job's timezone.
- Each run executes `bash -c <command>` in `TERMINAL_WORKDIR` as the terminal user with the terminal
  environment, so the same PATH, tools, `DOCKER_HOST`, and dotfiles-managed credentials are
  available; `WEB_TERMINAL_JOB_ID` and `WEB_TERMINAL_JOB_NAME` identify the job. Runs have no TTY or
  stdin and do not appear in any terminal session. Combined stdout and stderr is kept per run, up to
  1 MiB, for the last 20 runs of each job.
- A job never overlaps itself: when its schedule fires while the previous run is still active, the
  new run is recorded as skipped. **Run now** starts a manual run and is refused while a run is
  active. **Stop**, a reached timeout, and **Delete** send SIGTERM to every process in the run's
  Linux session and escalate survivors to SIGKILL after two seconds. Deleting a job also removes its
  history and logs. **Pause** keeps the job but stops scheduling it. A run finishes when every
  process holding its output has closed it, as with cron, so redirect the output of background
  processes a job leaves behind (`nohup cmd >/dev/null 2>&1 &`).
- Job definitions and logs are stored in `$TERMINAL_HOME/.local/state/web-terminal/jobs` and survive
  redeployment on persistent storage. Schedules only fire while the application is running: runs
  missed during downtime are not replayed, and runs active during a shutdown or restart are stopped
  and recorded as interrupted.
- Keyboard characters follow the active layout on the browser device. Spawned shells use a UTF-8
  locale so international characters such as `ß` work for typed and pasted input.
- A session accepts one browser client. Opening it in a newer tab replaces the older tab
  without stopping the PTY.
- Deleting a terminal session is destructive: it sends SIGHUP to every process in the PTY's Linux
  session and escalates survivors to SIGKILL after two seconds.
- A naturally exited shell disappears from the sidebar and can be recreated under the same name.
- Terminal processes and running jobs do not survive an application, container, or Coolify
  restart. Files and scheduled job definitions under persistent storage do survive.
- Run only one application replica because login state and terminal sessions are process-local.
- Store repositories under `TERMINAL_WORKDIR`, for example `/code/projects/my-app`. They survive
  redeployments only when Coolify mounts persistent storage at that path.
- `cd ~` returns to `/code` with the default configuration.

To switch identity providers, create an equivalent standard client registration and replace the
three `OIDC_*` variables. No application code or terminal-data migration is required.

## Run Locally

Install Node.js 24, chezmoi, and the compiler, make, Python, and pkg-config dependencies needed to
build `node-pty`, then run:

```bash
npm ci
cp .env.example .env
```

Register `http://localhost:3000/auth/callback` and `http://localhost:3000/` with a development OIDC
client. Set its three `OIDC_*` values in `.env`, choose writable absolute terminal paths, export the
file's values, and start the same entrypoint used by Coolify:

```bash
set -a
source .env
set +a
bash scripts/start.sh
```

Open `http://localhost:3000`. Use `NODE_ENV=development` when testing locally without HTTPS. The
full bundled system toolset, Chromium, and nested Podman stack are provided by the Dockerfile image,
not by `npm ci`. Build the image on a normal rootful Podman host or a rootless host with subordinate
UID/GID ranges. The deployed terminal's deliberately single-ID nested Podman can build ordinary
compatible project images, but it cannot install this image's multi-owner RPM payloads. When
running the completed image, use the same `/dev/fuse`, `/dev/net/tun`, and security options
documented for Coolify.

## Troubleshooting

- **Application exits before listening:** Confirm the issuer discovery document is reachable and
  publishes authorization, token, and RP-Initiated Logout endpoints. A provider without
  `end_session_endpoint` is incompatible.
- **OIDC callback is rejected:** Confirm the registered Authorization redirect is exactly
  `<PUBLIC_ORIGIN>/auth/callback`, the client is confidential, Authorization Code and PKCE S256 are
  enabled, and the application requests only `openid`.
- **An unexpected identity can sign in:** Restrict the OIDC application's access policy to the
  intended user, administrator group, or equivalent provider-managed rule.
- **The provider denies the intended identity:** Review the OIDC application's access policy and
  the provider's policy evaluation result.
- **Provider logout is rejected:** Register `<PUBLIC_ORIGIN>/` as the post-logout redirect URI.
- **Sessions cannot be created:** Check application logs for a `node-pty` spawn failure and confirm
  `TERMINAL_WORKDIR` and `TERMINAL_HOME` are absolute, writable directories.
- **Sessions disappeared after deployment:** This is expected when the application process or
  container restarts; only files stored on a persistent volume survive redeployment.
- **Agent-browser reports a Fontconfig error or loses Chromium:** Redeploy the latest image and
  verify `FONTCONFIG_FILE=/etc/fonts/fonts.conf`, `FONTCONFIG_PATH=/etc/fonts`, and
  `command -v chromium-browser`. Do not run agent-browser's browser installer.
- **A locally built GUI cannot load X11 or Vulkan libraries:** Redeploy the latest image and verify
  `XDG_DATA_DIRS=/usr/local/share:/usr/share` and `LIBGL_DRIVERS_PATH=/usr/lib64/dri`. Build against
  the native CentOS headers and libraries instead of introducing a foreign dynamic loader.
- **An X11 GUI reports that no display is available:** Launch it through `xwfb-run`. CentOS Stream
  10 uses the Cage/Xwayland wrapper instead of Xvfb. xdotool can see only X11 clients inside that
  wrapper's display, not native Wayland clients elsewhere.
- **Terminal starts in the wrong place:** Ensure `TERMINAL_WORKDIR` is an absolute path matching
  the persistent-volume destination.
- **`cd ~` opens the wrong directory:** Check `TERMINAL_HOME`; it defaults to `TERMINAL_WORKDIR`.
- **Dotfiles fail on first startup:** Confirm the container can reach GitHub. Later update failures
  fall back to the existing local checkout.
- **Startup reports that `/dev/fuse` is unavailable:** Load the host `fuse` module, confirm
  `/dev/fuse` exists, and copy the documented Custom Docker Options into Coolify exactly.
- **Startup reports that `/dev/net/tun` is unavailable:** Load the host `tun` module, confirm
  `/dev/net/tun` exists, and copy the documented Custom Docker Options into Coolify exactly.
- **Startup reports that user namespaces are blocked:** Confirm both `seccomp=unconfined` and
  `apparmor=unconfined` are present in Coolify's Custom Docker Options, then redeploy.
- **Startup reports that nested proc mounts are blocked:** Add
  `--security-opt systempaths=unconfined` to Coolify's Custom Docker Options, then redeploy.
- **Podman warns that no subordinate UID or GID ranges are configured:** This deployment
  intentionally uses a single UID mapping so it can remain rootless without `SYS_ADMIN`. Different
  owners inside nested images are flattened to UID/GID 1000 in persistent Podman storage.
- **A Docker-compatible client cannot connect to Podman:** Verify
  `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock` and
  `curl --unix-socket "$XDG_RUNTIME_DIR/podman/podman.sock" http://localhost/_ping` returns `OK`.
  Do not use `systemctl --user`; the application starts the API service without systemd.
- **Startup rejects Podman, networking, or its database backend:** Redeploy the current Dockerfile
  image and run
  `podman info --format '{{.Host.DatabaseBackend}} {{.Host.NetworkBackend}} {{.Host.RootlessNetworkCmd}} {{.Host.RootlessPortForwarder}}'`.
  The values must be `sqlite netavark pasta rootlessport`, Podman must be version 6 or newer, and
  `slirp4netns` must be absent.
- **The one-time Podman 6 storage reset fails:** Inspect the startup error and correct ownership or
  mount problems below `TERMINAL_HOME`; startup retries the incomplete reset on the next launch.
  Legacy nested containers, images, volumes, and custom networks are intentionally not preserved.
- **Podman rejects CPU, memory, or cgroup flags:** Nested cgroups are intentionally disabled.
  Run the container without those flags or use a separate container host when resource delegation
  is required.
- **Podman storage consumes too much space:** Inspect it with `podman system df` and remove unused
  data with `podman system prune`; Podman storage persists below `TERMINAL_HOME`.
- **Build logs mention Railpack or Mise:** Change the Coolify Build Pack to Dockerfile and set the
  Dockerfile location to `/Dockerfile`. Remove stale `RAILPACK_*` overrides, then rebuild.
- **The CentOS base exits with an x86-64-v3 error:** Move the deployment to an x86_64 host whose
  CPU supports the x86-64-v3 baseline, or use a supported Arm64 host.
- **Terminal stays on “Connecting” or repeatedly reconnects:** Confirm the reverse proxy preserves
  WebSocket upgrades and `PUBLIC_ORIGIN` exactly matches the browser-facing scheme, host, and
  non-default port. Do not include a path.
- **Native dependency installation fails locally:** Install a C/C++ compiler, make, Python, and
  pkg-config, then rerun `npm ci` under Node.js 24.
- **Health check fails:** Verify all required `OIDC_*`, `SESSION_SECRET`, and `PUBLIC_ORIGIN`
  variables are set and discovery succeeds.
