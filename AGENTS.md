# Repository Instructions

## Build and Verification

- Use Node.js 26.x. Treat `package.json` `engines.node` as the runtime source of truth.
- Use npm and preserve `package-lock.json`. Install exact dependencies with:

```bash
npm ci
```

- Regenerate `package-lock.json` with the npm version that the image installs (`nodejs26-npm`).
  Another npm version can write a lockfile that `npm ci` rejects during the image build.

- Keep `agent-browser` and `pnpm` as exact production dependencies so `npm ci`
  installs them into the immutable image. Advance the pins and lockfile
  when newer compatible stable releases are available.
- Keep coding assistants and Git Wrangler as user-installed tools in the persistent terminal
  home. Each project declares and pins its own test runner.
- Initialize Homebrew in the container as the terminal user at `$TERMINAL_HOME/.linuxbrew`
  with the checksum-verified installer. Reuse an existing installation across redeployments.
  Keep the Homebrew bin and sbin directories after the image commands on the shell and job PATH.
  The resolved prefix must fit Homebrew's 26-byte limit on Linux.
- Keep `allowScripts` limited to version-pinned approvals for `agent-browser` and `node-pty`.
  Their installation scripts provide required native executables. Update each approval with
  its dependency version.

- The repository has no lint, type-check, or build script. After JavaScript changes, run the
  applicable syntax checks and targeted Node tests:

```bash
for file in *.js public/js/*; do node --check "$file"; done
node --test test/*.test.js
```

- Check layouts with `agent-browser --hide-scrollbars false`. It hides scrollbars by default, and with them boxes that
  scroll by mistake.
- Use `npm start` only when a runtime check is necessary. The app exits unless the three `OIDC_*`
  variables, `SESSION_SECRET`, and `PUBLIC_ORIGIN` are set and discovery succeeds.
- After shell-script changes, run `bash -n` on every file under `scripts/`.
- For a full local run, install chezmoi and the `node-pty` build dependencies (compiler, make,
  Python, pkg-config), copy `.env.example` to `.env` with writable absolute terminal paths, register
  `http://localhost:3000/auth/callback` and `http://localhost:3000/` with a development OIDC client,
  and set `NODE_ENV=development` when running without HTTPS:

```bash
set -a; source .env; set +a
bash scripts/start.sh
```

- The system toolset, Chromium, and nested Podman come from the image, not from `npm ci`. Run the
  image with the devices and security options listed in the README.

## Security and Architecture

- Keep `app.js` as the Express entrypoint for OIDC login, local sessions, CSRF protection,
  static assets, health checks, and authenticated terminal WebSockets.
- Use `openid-client` discovery and Authorization Code with PKCE S256, state, and nonce.
  Require authorization, token, and RP-Initiated Logout endpoints before listening, request only
  `openid`, and use the OIDC provider's application access policy as the sole admission control.
  Do not add application-level identity or claim allowlists.
- Keep OIDC tokens out of authorization after callback. Discard access and refresh tokens, retain
  the ID token only for `id_token_hint`, and regenerate a bounded local application session.
- Local sessions end 30 days after sign-in and are never extended. Enforce that deadline on protected
  HTTP, WebSocket upgrade, and heartbeat paths. Logout destroys the local session before the
  provider's logout; expiry destroys only the local session.
- Cap timers that wait for the session deadline at `MAX_TIMER_MS`: Node fires longer ones at once.
- Keep terminal WebSockets in `ws` no-server mode at `/ws/terminal`. Authenticate upgrades with
  the Express session middleware, require `Origin` to exactly match the normalized
  `PUBLIC_ORIGIN`, validate session IDs, and never create a session during an upgrade. Do not
  infer the public origin from reverse-proxy headers.
- Keep application-managed terminal sessions process-local in `terminal-session-manager.js`. Each
  session, keyed by a server-generated random ID, owns one `node-pty` Bash process, a headless xterm
  with 10,000 lines of scrollback, an ordered state/output queue, and at most one attached browser
  client.
- Creating a session never asks for a name. Label each session with the terminal title set by its
  foreground program, only while the non-shell process group that set it remains in the foreground;
  otherwise label it with the working-directory folder. A name the user gives replaces that label
  until it is cleared. List sessions in creation order unless the user moves them. Names and
  positions live in the session manager like the sessions, change through
  `PATCH /api/terminal-sessions/:id`, and are edited in the active session's row. The active session's
  label is also the browser tab's title and, at widths of 720px or less, part of the button in the
  toolbar's first row that opens the session list.
- Feed PTY output through headless xterm before sending it. Reconnect snapshots must serialize
  retained normal scrollback and the active/alternate screen before live output resumes.
  `@xterm/addon-serialize` omits some terminal modes, such as the mouse report format; add those in
  `serializeMissingModes`.
  The browser confirms displayed output with `displayed` messages. While more than 256 KiB is
  unparsed or unconfirmed, the PTY is not read, which blocks the program instead of buffering.
- Browser disconnects, refresh, session switching, and logout must detach clients without stopping
  PTYs. A newer client replaces the older client for the same session.
- Detach the terminal WebSocket while the page is hidden and restore from a snapshot on return.
  Browsers throttle hidden pages, so a socket left attached queues output and replays it on return.
- Tell programs about theme switches through mode 2031, which xterm.js lacks. The browser sends its
  theme when a terminal is ready and after each switch, once xterm has the new colors, because
  programs then query them. The session manager sends `CSI ? 997 ; 1 n` (dark) or `2 n` (light) only
  to the foreground process group that enabled the mode, and only when the theme changed for it.
- Treat terminal-session deletion as the only UI operation that intentionally stops PTY processes.
  Signal every process in the PTY's Linux session with SIGHUP, then SIGKILL survivors after two
  seconds. Natural shell exit removes the session.
- Keep scheduled jobs process-local in `scheduled-job-manager.js`, scheduled in-process with the
  exact `croner` dependency. Persist definitions and bounded run history under
  `$TERMINAL_HOME/.local/state/web-terminal/jobs` with atomic owner-only writes. Each run is a
  detached `bash -c` process in `TERMINAL_WORKDIR` with the secret-free terminal environment, no
  TTY, and output capped at 1 MiB per run for the last 20 runs. A job never overlaps itself;
  scheduled runs that would overlap are recorded as skipped. Schedules are five-field cron
  expressions or `@hourly` to `@yearly` in an IANA timezone. Runs receive `WEB_TERMINAL_JOB_ID` and
  `WEB_TERMINAL_JOB_NAME` and finish when every process holding their output has closed it. Job stop, timeout, deletion, and
  application shutdown signal the run's Linux session with SIGTERM, then SIGKILL survivors after
  two seconds. Missed runs are not replayed after downtime, and runs active at shutdown are
  recorded as interrupted. Job APIs require authentication, and mutations require CSRF.
- Transcribe dictation with ElevenLabs Scribe v3 in `voice-transcription.js`. The browser submits the
  recording as made (WebM, MP4, or Ogg), and only the server talks to ElevenLabs, with
  `ELEVENLABS_API_KEY`; without the key dictation is off and the app still starts. Log failures with
  the status and ElevenLabs' error identifier only, never with audio, transcripts, or the answer.
  Never pass on its 401: the browser takes a 401 as an expired login.
  Recordings stop at five minutes and are refused over 10 MiB; each login session runs one
  transcription at a time with a 60-second timeout and no retries. Insert the cleaned text once into
  the terminal where recording began, without pressing Enter. Hiding the page, logging out,
  switching sessions, or disconnecting cancels it, and results never replay after a reconnect.
- Each session owns a previews folder, `<temporary folder>/previews-<random>/<session ID>`, named in its shell's
  `WEB_TERMINAL_PREVIEWS`. Agents copy files there to show them; **Previews** counts and opens the non-hidden files
  at its top level. The random root belongs to one server process, so a second instance never touches it. Remove a
  session's folder when the session ends and the root at shutdown. Scheduled jobs get no such folder.
- `public/js/file-viewer.mjs` is the only place that shows files in the app: from Previews, from Files, and from
  file links in the terminal. Those are plain addresses or marked up with OSC 8; without its own `linkHandler`,
  xterm.js opens the second kind itself after a warning. Clicks with a modifier key stay ordinary links. Frames
  keep keys and touches to themselves, so stepping must always work with the footer buttons too. Above
  720px a list of all files stands beside the open one; its thumbnails are the image files themselves, loaded
  lazily and only up to 5 MiB.
  Nothing is edited in the viewer, because closing it could lose a change; **Edit** opens `.jsonl` tables and Markdown
  files in a tab.
- An open folder, the viewer's list, and the open file are checked every three seconds through `checkWhileOpen` in
  `public/js/dialogs.mjs`, only in the topmost dialog of a visible page. The viewer compares `X-File-Version`: it
  replaces changed text at once and follows its end, but offers **Reload** for everything else, because reloading would
  lose the zoom, the page, or the playback position. A framed table checks its file itself. Redrawn lists keep their
  scroll position and focus, and never change while a row is pressed.
- Images and PDFs zoom alike: with buttons, Ctrl and the wheel, and two fingers. `public/js/image-view.mjs` does it for
  images, whose buttons are in the viewer's header, and shares its wheel handling with `pdf-view.mjs`.
- Show PDFs in the viewer with the exact `pdfjs-dist` dependency and its `PDFViewer` component, in
  `public/js/pdf-view.mjs`; a new tab keeps the browser's own view, which prints. Use the legacy build, because the
  other one needs very recent browsers. Load it with the first PDF only. Workspace PDFs are untrusted: never enable
  its scripting, forms, or editors, and allow WebAssembly only in the worker, through the policy of its file.
- Show STL files in the viewer with the exact `three` dependency, in `public/js/model-view.mjs`; load it with the first
  model only. `public/js/stl-reader.mjs` reads them in a worker into the file's own buffer and leaves out the stored
  normals, because files reach 100 MB and phones have little memory. Phones also lose the connection during such
  downloads, so the worker continues them with `Range` and `If-Range`. Draw only when something changes. Draw triangle
  edges in the shader: `material.wireframe` builds a huge index on the main thread and turns flat shading off.
  `destroy` must release the WebGL context, because browsers keep only a few and every file gets its own. The content
  route treats STL files like any other file.
- STL files name no parts, so `public/js/stl-parts.mjs` finds them in the worker: triangles that share corners belong
  together, and small pieces inside a part count to it. It reorders the triangles within the same memory, and all parts
  draw from that one buffer. `public/js/model-parts.mjs` lists them by picture instead of name. A click finds its part by
  drawing one pixel, because a search through millions of triangles is slow.
- Uploads go to `/api/uploads` one file at a time in chunks of at most 8 MiB, each file limited by
  `UPLOAD_LIMIT_MIB`. Partial files are `.web-terminal-upload-*.part` in the destination folder,
  identified by name, size, and modification time, so uploads resume after a reload, logout, or
  redeployment. Never overwrite an existing file. Partials untouched for 24 hours are pruned by the
  next upload into that folder. Uploads never insert terminal input.
- Pasted images and camera photos (PNG, JPEG, WebP, up to 10 MiB) are stored in
  `$TERMINAL_HOME/.cache/web-terminal/clipboard-images`, pruned after 24 hours, and their absolute
  path is inserted once without executing anything. The browser re-encodes photos as JPEG at most
  2048 pixels wide or high, which drops metadata such as GPS location. A photo's path may be
  inserted up to 30 seconds after the terminal reconnects.
- Programs that track the mouse select and copy by themselves; Shift+drag, and any drag elsewhere,
  selects in xterm, which copies at once. Keep a selection visible until a click, typing, or scrolling.
- Apply OSC 52 clipboard writes and ignore OSC 52 reads. `Ctrl+V` is reserved for browser paste of
  text or images; `Ctrl+Shift+V` is text only.
- Keep workspace file access in `workspace-file-store.js`, opening at `TERMINAL_WORKDIR`, resolving
  leading `~` and `~/...` against `TERMINAL_HOME`, with access to any path the server user can
  reach, resolved from `/` through pinned directory descriptors with `O_NOFOLLOW`. `/api/files/content/*` serves single
  workspace files and `/api/files/archive` serves folders; no other route serves workspace content.
  Folder archives are streamed with the exact `yazl` dependency as `application/zip` attachments
  with `nosniff`, contain only regular files and directories opened through their parents' pinned
  descriptors, include dot-entries only when requested, and are aborted on disconnect and
  shutdown. Treat workspace files as untrusted. Serve the allowlisted images, PDFs, audio, and
  video inline, other valid UTF-8 files as `text/plain`, and everything else as an attachment.
  On `?view=markdown` for `.md` and `.markdown`, generate a script-free HTML reader with the
  exact server-side `markdown-it` and `github-slugger` dependencies. Cap preview input at
  512 KiB, escape embedded HTML, and resolve local image requests through the content route.
  Links open in a new tab, except those to headings and other Markdown files, because the viewer frames the reader.
  A framed reader (`Sec-Fetch-Dest: iframe`) leaves out its header, and a framed table keeps only its tools there.
  Framed pages have the class `preview-framed` and lie on the dialog's surface instead of in a box of their own,
  as text files do.
  Show task-list checkboxes and link bare `http(s)` addresses, as GitHub does.
  Show leading YAML frontmatter, parsed with the exact `js-yaml` dependency and capped at 1,000 values, by the
  shape of its values and never by their names: a mapping has a row for each key at every level, a list of plain
  values becomes tags, and mappings of plain values with a key in common become a table with a row for each.
  Colors get a swatch. Each nested top-level value scrolls on its own so long values in other rows wrap to the
  page. Invalid or oversized frontmatter is shown as an escaped YAML code block.
  Render `$…$` and `$$…$$` math with the exact `katex` and `@mdit/plugin-katex-slim`
  dependencies, with untrusted commands off and no server log of document content. Render
  `mermaid` fences with the exact `beautiful-mermaid` dependency as inline SVG colored by theme
  tokens, without its external font import; a diagram it cannot render falls back to the code block
  with an escaped note. Diagrams shrink to at most 70% of their rendered width on screen and scroll
  beyond that; printouts fit them to the page. They lie on the page without a box: `style.css` overrides
  some of the library's internal `--_*` colors and its corners, so check those names when updating it.
  Both plugin packages are ES modules loaded with `import()`. The diagrams'
  `<style>` blocks are the only reason the reader's policy allows inline style elements; it still
  runs no script.
  On `?view=edit` for the same files, generate the Markdown editor in `markdown-editor.js`, a page without file content
  that has the table's policy. Keep it apart from the reader, which must never run a script. `public/js/markdown-editor.mjs`
  saves shortly after typing and never overwrites a file that changed on disk without asking. A textarea knows only `\n`,
  so `public/js/line-endings.mjs` gives unedited lines their own endings back; a byte order mark is kept too.
  On `?view=jsonl` for `.jsonl` up to 5 MiB, generate a table page without file content whose only
  scripts are the same-origin `public/js/jsonl-*.mjs`, `file-saving.mjs`, `icons.mjs`, `theme.mjs`, and `dialogs.mjs`
  modules; its policy keeps `script-src 'self'` and `style-src 'self'` without inline script or style, and it builds
  the DOM with text nodes only.
  Its document model in `public/js/jsonl-document.mjs` keeps each cell's JSON source text, so unedited
  values and lines are written back exactly. Column kinds in `public/js/jsonl-columns.mjs` affect
  display, editors, and filters, never what is stored. Date columns store `YYYY-MM-DD` and show and
  accept `DD.MM.YYYY`, as defined in `public/js/jsonl-dates.mjs`. `PUT /api/files/content/*` is the only route
  that changes workspace content besides uploads: it replaces existing regular `.jsonl` files up to
  5 MiB and Markdown files up to 512 KiB, requires authentication and CSRF, refuses a version other than the `X-File-Version` the caller
  loaded, and publishes by atomic rename with the file's mode preserved.
  The reader, the editor, and the table share the page header rendered by `file-preview.js`.
  Every non-PDF inline response must carry the `sandbox` Content-Security-Policy and `nosniff`.
  Serve workspace HTML as `text/html` only on `?view=html` and only with `HTML_CSP` from `app.js`, which gives it an
  opaque origin and no network. Never add `allow-same-origin`, popups, or top navigation to it, and never drop the
  header for the iframe's `sandbox` attribute, because the page also opens in a tab.
  The files other than PDFs, the Markdown reader and editor, and the table allow framing by this origin; the app's pages allow none.
  File and folder reads require authentication.
- The deployment's proxy compresses responses and then drops `Content-Length`, despite `no-transform`. Browser code reads
  a file's size from `X-File-Size`. Check downloads behind a compressing proxy, because a local run does not show it.
- Browsers keep files from the content route, but ask before each use whether they still have the same `ETag`, which also
  checks the login. Never let them reuse a file without asking. Pictures still in the page are reused without asking, so
  give images and media the `version` that `fileContentUrl` adds to the address. Downloads are not kept, and logout clears what is with
  `Clear-Site-Data`. The viewer's request for the first byte must stay out of the cache: browsers would then ask for the
  rest as a part, which the proxy does not compress.
- Close every `FileHandle` on every path. Node ends the whole process, and with it all sessions, when it collects an
  open one. Send files and archives with `sendStream`, because `pipeline` leaves its source open if the browser has left.
- Keep Express configured for exactly one trusted proxy hop. Do not use unrestricted `trust proxy`.
- Never commit `.env` or real credentials. Keep variable names and defaults synchronized across `app.js`, `.env.example`, and the user-facing README.
- Keep all `OIDC_*` variables, `SESSION_SECRET`, and `ELEVENLABS_API_KEY` out of terminal and chezmoi environments.
  Express must retain them.
- Also keep server and deployment settings (`NODE_ENV`, `PORT`, `HOST`, `PUBLIC_ORIGIN`, `TRUST_PROXY`, `UPLOAD_LIMIT_MIB`,
  `SOURCE_COMMIT`, `COOLIFY_*` metadata) out of those environments so they cannot change projects run in a
  terminal. Keep `SERVER_ONLY_ENVIRONMENT` in `app.js` and `server_only_environment` in `scripts/start.sh` identical.
- Login sessions survive restarts in `login-session-store.js`, a bounded SQLite file (`node:sqlite`) under
  `$TERMINAL_HOME/.local/state/web-terminal/logins` that holds only hashes of the session IDs. PTY sessions are
  process-local. Do not configure multiple application replicas without replacing that design.
- Serve only the pinned xterm browser module, fit and web-links addons, stylesheet, the KaTeX stylesheet and its
  woff2 fonts, PDF.js with its data files, Three.js with its orbit controls, the control icons, and self-hosted
  font files through explicit same-origin vendor routes. Use xterm's DOM renderer with a line height of `1` so adjacent block-character rows remain
  continuous. Do not copy package artifacts into the repository or add a bundler.
- At widths of 720px or less, the key toolbar stays usable while the software keyboard is open:
  `100dvh` layout that does not shrink with the keyboard, 44px rows, and controls that fire exactly
  once per touch. Only Ctrl and Alt open the keyboard; all other controls leave focus and the
  keyboard unchanged, and consuming a modifier clears all armed modifiers. One-finger drags scroll
  the history, or become wheel input in alternate-screen and mouse-tracking programs.
- Handle toolbar taps in the deduplicated `click`, not in `pointerup`, and give touch no `:active` style.
  Change focus only through `MobileTerminalFocusManager`: iOS opens the keyboard only for a focus made
  synchronously in the tap, after a blur, and the blur must come before a modifier is armed. Do not
  add listeners to xterm's textarea, not even to fix iOS dictation. Earlier changes here passed in
  Chromium's emulation and broke on iPhones, so report them as unverified until tried on one.
- Give text inputs at least `16px` at phone widths; iOS Safari zooms the page on focus otherwise.
- The Files dialog opens in the active terminal's working directory, else in `TERMINAL_WORKDIR`. It
  omits symlinks from lists, shows hidden entries only while the eye button is on, and lists
  folders before files, each sorted by name by default or newest-first while the sort toggle is on.
  Typing the path of a file shows its folder and opens it in the viewer; the New session dialog only shows the folder.
- The Files and New session dialogs show the same folder browser, `public/js/folder-browser.mjs`, from the template in
  `views/terminal.html`. Change it there and never copy it. The New session dialog, `public/js/session-folder.mjs`, opens
  in the home folder and lists folders only, below the ones in which sessions were started last. `recent-folders.js`
  keeps those in `$TERMINAL_HOME/.local/state/web-terminal/recent-folders.json`.
- Dialogs close with Close, Escape, or an outside click, except that an outside click never closes a
  job being created or edited. Show errors next to the action and no routine success messages.
- Ctrl+K focuses the search field of the topmost dialog or the table, through `bindSearchShortcut`. Never take it
  from the terminal, where shells delete to the end of the line with it.
- When a poll redraws a list, build the new rows first, swap them in with one `replaceChildren` call, and set
  `scrollTop` only on attached elements. Otherwise iOS can jump to the top, which Chromium does not show.
- `views/` and `public/` are served directly; there is no frontend framework or asset build step.
  The terminal view alone gets the icon sprite inserted at startup.
- The interface uses the `design-system` skill. `public/css/theme.css` is a copy from it: never edit
  it here. The accent is `data-accent` on `<html>`, in `views/*.html`, `error-page.js`, and
  `file-preview.js`. Do not define other accents.
- Link `theme.css` before every other stylesheet. `public/css/style.css` takes every color from its
  variables and defines none. The server reads the `theme` cookie and puts `data-theme` on `<html>` in
  every page, because the Markdown reader runs no script and no page may use inline script. Dark is
  the default. The `@media print` block repeats the light values of `theme.css`, so update both
  together. Printouts are always light, leave out the preview header, and keep headings and paragraphs
  that are bold throughout with what follows.
- The terminal's colors are `TERMINAL_THEMES` in `public/js/theme.mjs`, because xterm.js needs plain hex
  values. Their backgrounds match `theme.css`, the cursor has the color of the text, and the ANSI
  colors use the theme's state hues. The selection is a tint of the accent; do not
  match it to the selection colors of programs. Keep the minimum contrast ratio in the light theme, because
  programs choose colors for a dark background, and keep the dark entry free of it.
- Size controls with `--control`, `--control-small`, and `--field-text`, which grow on phones and touch
  screens. Dialogs share the `.app-dialog` parts: a header with the title and a round Close button, a
  body that alone scrolls, and a footer with the primary button last. The keys of the phone toolbar are
  drawn on `::before` with a gap between them, while their touch areas meet.
- Draw every icon with Lucide from the exact `@iconify-json/lucide` dependency, which is far smaller
  than the official packages. `icons.js` lists the icons in use and builds the sprite that pages
  inline; add an icon there before referencing it through `iconMarkup`, `icon` in
  `public/js/icons.mjs`, or `<use href="#icon-name">`. Do not hand-draw paths or use font glyphs as
  icons. Use `.tag` and `.status-badge` for labels so that tags and statuses look alike.
- Keep native controls, and style every part that CSS can reach with the theme tokens, so that no
  browser default look stands out: the opened list of a select (`appearance: base-select` with
  `::picker(select)`), checkboxes, radios, sliders, progress bars, file buttons, number and search
  field buttons, details markers, scrollbars, and autofilled fields. The shared rules are under
  "Native controls" in `public/css/style.css`. `color-scheme` matches the theme, so that the parts
  CSS cannot reach follow it. Leave those native, such as `alert`, date pickers, and datalists, and
  do not build a custom component just for looks. Style the opened select list only for
  `(hover: hover) and (pointer: fine)`, so that phones and tablets keep their own picker. Options of
  a styled list receive key and pointer events, which bubble to the select's ancestors. Name a select
  with `aria-labelledby` instead of `<label for>`: clicking a label does not close an open styled list.
  The job timezone is the one custom list, in `public/js/timezone-field.mjs`: a text field that lists
  matching zones, because a select of over 400 is too long to browse and a datalist cannot be styled.
  Marks inside controls are masks of the `CONTROL_ICONS` in `icons.js`, served at `/vendor/icons/`.
- The iPhone Home Screen app needs `scope: "/"` in `public/manifest.webmanifest` (else Safari's bars
  appear on other pages), and `#status-bar-color` without the `black-translucent` status bar style (else
  iOS blurs the top). Its PNG icons use the dark theme's logo color, because iOS also puts it on black.

## Deployment Configuration

- The production image is built by the repository `Dockerfile` from CentOS Stream 10. Coolify uses
  its Dockerfile build pack with `/Dockerfile`; do not add a Railpack deployment plan (`railpack.json`).
- CentOS Stream 10's x86_64 image requires an x86-64-v3 host CPU. Keep that operator constraint in
  the Coolify README whenever the base remains CentOS Stream 10.
- Keep runtime versions in the native `package.json` engine declaration. Node.js 26 is the
  current LTS line and is installed from CentOS/EPEL's maintained `nodejs26` stream. Do not preserve
  Node 26 after it ceases to be the appropriate maintained line; update the engine, image package,
  tests, and documentation together.
- Always install `nodejs26-full-i18n` with `nodejs26`. The base package is built with small ICU
  (English only) and expects its data in `/usr/share/node-26/icudata`; without it `Intl.Segmenter`
  crashes the process with a segmentation fault and every non-English locale (for example `de-AT`)
  silently formats as English. The Dockerfile verifies both at build time.
- The floating CentOS Stream 10 base and `dnf update` intentionally take current distribution
  updates on each image rebuild. Install system tools, Chromium, Fontconfig, Mesa, uv, Podman, and
  build dependencies natively with DNF; do not add a Nix runtime or Nix store paths.
- Keep `poppler-utils` in the DNF list. Claude Code's Read tool needs `pdftoppm` to open PDFs, and
  `pdftotext` extracts their text; the Dockerfile verifies both at build time.
- Railpack v0.43.0 and xdotool v4.20260303.1 are the current checksum-verified artifact releases.
  Their installers must support the documented architectures, reject unknown artifacts, and
  advance when newer compatible stable releases exist. Railpack is bundled for use in other
  projects; `railpack build` needs a BuildKit daemon, which the image does not provide. Coolify builds this application with its Dockerfile.
- Chromium and the native `/etc/fonts` configuration support `agent-browser`; do not use
  agent-browser's runtime browser installer. Keep `FONTCONFIG_FILE=/etc/fonts/fonts.conf`,
  `FONTCONFIG_PATH=/etc/fonts`, and `AGENT_BROWSER_CONTENT_BOUNDARIES=1` in the terminal
  environment. Keep `XDG_DATA_DIRS=/usr/local/share:/usr/share` and
  `LIBGL_DRIVERS_PATH=/usr/lib64/dri` in the image so locally built GUIs find X11 and Vulkan.
- CentOS Stream 10 has no Xvfb package. Keep `xwfb-run` from `xwayland-run` configured with the Cage
  headless Wayland compositor, and build the current checksum-verified xdotool release. xdotool
  controls X11 clients in that dedicated Xwayland session; it does not control unrelated native
  Wayland clients.
- Install Podman 6 or newer, Netavark, Aardvark DNS, Pasta, rootlessport, conmon, crun, and
  fuse-overlayfs from the maintained CentOS Stream 10/EPEL repositories. Pasta provides the outer
  rootless network namespace while Netavark/Aardvark provide bridge networking and DNS, including
  Docker-compatible explicit `bridge` requests. Do not install `slirp4netns`.
- Override CentOS's automatic RHEL subscription mounts with the managed empty
  `/etc/containers/mounts.conf`. Those implicit `/run/secrets` mounts do not belong in this
  development terminal and fail with single-UID storage; explicit Podman secrets remain supported.
- Keep the compiler, make, Python, and pkg-config system packages required to build `node-pty`.
  Do not add ttyd or tmux back to the image.
- `scripts/start.sh` validates and creates terminal paths, performs the one-time UID/GID 1000
  ownership migration, performs the one-time clean Podman 6 storage initialization, validates
  nested rootless Podman, applies chezmoi as the terminal user, starts the rootless
  Docker-compatible Podman API at `$XDG_RUNTIME_DIR/podman/podman.sock`, exports `DOCKER_HOST` and
  `TESTCONTAINERS_HOST_OVERRIDE=localhost`, and then drops to that user before replacing itself with
  `node app.js` under `catatonit`, which as PID 1 reaps orphaned terminal and job processes and forwards stop signals to Node. The storage initializer
  intentionally removes legacy containers, images, volumes, runtime data, and custom networks
  while preserving registry credentials and unrelated terminal data. It must validate every
  deletion target, retry after an interruption, and never reset state again after writing its
  completion marker, `~/.local/state/web-terminal/podman6-storage-reset-v1`. The Node shutdown path must close WebSockets
  before it terminates all child PTYs and running scheduled jobs, so that browsers reconnect instead
  of reporting an ended shell, and must cut off connections that stay open.
- The PTY environment sets `HOME`, XDG directories, PATH, `TERM=xterm-256color`, and
  `COLORTERM=truecolor`; the Express process keeps the container's original HOME while running as
  UID/GID 1000.
- Keep `TERMINAL_WORKDIR` defaulted to `/code` and `TERMINAL_HOME` defaulted to the effective work
  directory. Both must be absolute, directory creation must remain idempotent, and new PTY
  sessions must start with the managed terminal Bash configuration in the folder chosen in the New session dialog, else
  in the active session's working directory, or in `TERMINAL_WORKDIR` when no session is open or that directory cannot
  be entered. A chosen folder that cannot be entered is an error, not a reason to start elsewhere.
- The terminal PATH must put `$TERMINAL_HOME/.local/bin` first and `/app/node_modules/.bin` second,
  include `/usr/local/bin`, and preserve the image PATH so pinned CLIs, user scripts, locally installed
  image commands, and native distribution packages are callable.
- Keep nested Podman rootless in single-UID mode, with no subordinate UID/GID ranges and
  `ignore_chown_errors` enabled for fuse-overlayfs storage under `TERMINAL_HOME`. Keep Buildah
  chroot isolation, file events, and inner cgroups disabled. Keep the SQLite database, Netavark
  network backend, Pasta rootless command, and rootlessport bridge port forwarder explicit; startup
  expects `podman info` to report `sqlite netavark pasta rootlessport`. Never
  add `--privileged`, `SYS_ADMIN`, or a host Docker/Podman socket. Coolify must pass `/dev/fuse` and
  `/dev/net/tun`, and use unconfined seccomp, AppArmor, and system paths through Custom Docker
  Options.
- On first startup, initialize and apply `https://github.com/kaufmann-dev/dotfiles.git`. On later
  starts, update it; if the remote update fails, apply the existing local source. Do not continue
  after first-time initialization or local apply failures.
- Keep sign-in settings, environment variables, and Coolify settings together in the single
  `## Coolify Deployment` README section, not in separate sections or image build files. Keep the
  README short and user-facing; implementation details belong in this file.
- Build and test the repository Dockerfile with Podman, never Docker. Before starting a local
  project container, follow the repository's instance-enumeration rule. Building this system image
  requires rootful Podman or a rootless host with subordinate IDs because RPM payloads contain
  multiple owners; do not weaken the production image to make it self-build in the deployed
  single-ID terminal.
- Keep the dotfiles repository aligned with the browser and MCP defaults. The web terminal uses
  agent-browser and GitHub's remote MCP; Massive remains an optional credential-gated dotfiles
  integration and is not installed in this image.
- Treat `deploy/` as the manual VPS alternative. Update its systemd and Caddy examples whenever
  paths, ports, process commands, or WebSocket routing change.
