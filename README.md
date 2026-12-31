# Web Terminal

[Features](#features) · [Everyday Use](#everyday-use) · [Good to Know](#good-to-know) ·
[Included Tools](#included-tools) · [Coolify Deployment](#coolify-deployment) ·
[Troubleshooting](#troubleshooting) · [Development](#development)

A private development terminal in your browser. Sign in from any device and continue where you
left off: your shells keep running when you close the tab.

> **Warning:** Everyone who can sign in can run any command in the container. Use HTTPS and limit
> who may sign in at your identity provider.

## Features

| Feature           | What it does                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| Sessions          | Run several shells at once, labeled by what is running in them                                    |
| Files             | Browse, preview, download, and upload; folders download as ZIP                                    |
| Previews          | See what agents want to show you, such as screenshots, in one place                               |
| Markdown          | Read, edit, and print `.md` files with frontmatter, tables, math, diagrams, and images            |
| JSONL tables      | Edit `.jsonl` files as a table with sorting, filters, and undo                                    |
| STL models        | View `.stl` files in 3D from any side, with triangle edges, and show or hide their separate parts |
| Dictation         | Speak into the terminal in over 90 languages, transcribed by ElevenLabs                           |
| Photos and images | Take a photo or paste an image; its file path is inserted for you                                 |
| Scheduled jobs    | Run commands on a schedule and read their output                                                  |
| Phone support     | Touch keys for Ctrl, Alt, Shift, Esc, Tab, and arrows                                             |
| Themes            | Dark and light                                                                                    |

## Everyday Use

| Task                   | How                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| Start a shell          | **New session** opens it in the current folder; the folder button beside it lets you choose |
| Rename or move a shell | Pencil button on the open session; clear the name to undo                                   |
| Copy                   | Select text; it is copied automatically                                                     |
| Paste text or an image | `Ctrl+V` (`Ctrl+Shift+V` for text only)                                                     |
| Open a link            | Click it in the terminal                                                                    |
| Dictate                | **Dictate**, speak, stop, then press Enter yourself                                         |
| Open a file            | **Files**, then click it or type its path; `Ctrl`+click opens a new tab                     |
| See an agent's results | **Previews**, or click the link in the terminal                                             |
| Show a file yourself   | `cp file "$WEB_TERMINAL_PREVIEWS"`                                                          |
| Search                 | `Ctrl+K` in **Files** and in tables                                                         |
| Upload                 | Drop files on the terminal or on **Files**                                                  |
| Show hidden files      | Eye button in **Files**                                                                     |
| Edit a table           | Open the `.jsonl` file, then **Edit**; every change is saved at once                        |
| Edit a Markdown file   | Open the `.md` file, then **Edit**; what you type is saved by itself                        |
| Schedule a command     | **Scheduled jobs** → **New job**                                                            |
| Sign in to GitHub      | `gh auth login`                                                                             |
| Install tools          | `brew install`, `npm install --global`, or `uv tool install`                                |
| Open an X11 app        | Start it with `xwfb-run`                                                                    |

## Good to Know

| Topic                          | Details                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Closing the tab or logging out | Shells keep running                                                                                                                     |
| Deleting a session             | Stops everything running in it and deletes its previews                                                                                 |
| Restart or redeploy            | Stops shells and running jobs and deletes previews; files, job definitions, and your login stay                                         |
| HTML files                     | Open as pages that run their own scripts but cannot load anything else or reach the terminal                                            |
| Missed jobs                    | Not run later                                                                                                                           |
| Two windows, one session       | The newer window takes over; **Use it here** takes the session back                                                                     |
| Login                          | Ends 30 days after sign-in                                                                                                              |
| Uploads                        | 100 MiB per file by default; interrupted uploads resume                                                                                 |
| Dictation                      | Up to 5 minutes per recording; needs HTTPS and an ElevenLabs key; recordings are sent to ElevenLabs                                     |
| Dotfiles                       | [`kaufmann-dev/dotfiles`](https://github.com/kaufmann-dev/dotfiles) is applied on every start and replaces conflicting files it manages |
| Containers                     | Rootless Podman: no resource limits, no privileged containers                                                                           |

## Included Tools

| Area            | Tools                                                                  |
| --------------- | ---------------------------------------------------------------------- |
| Languages       | Node.js 26, npm, pnpm, Python 3, uv                                    |
| Git             | Git, `gh`, SSH, `git-filter-repo`                                      |
| Containers      | Podman 6+ with a Docker-compatible API                                 |
| Browser and GUI | `agent-browser` with Chromium, `xwfb-run`, xdotool                     |
| Packages        | Homebrew                                                               |
| Files and text  | `micro`, `bat`, `fzf`, `rg`, `fd`, `jq`, `yq`, `pdftoppm`, `pdftotext` |
| Deployment      | Railpack (inspect build plans), `chezmoi`                              |

## Coolify Deployment

**1. Prepare the host.** Load both kernel modules and make them load on boot:

```bash
sudo modprobe fuse && sudo modprobe tun
```

**2. Create the application and the sign-in client.**

| Setting                  | Value                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build Pack               | Dockerfile                                                                                                                                            |
| Base Directory           | `/`                                                                                                                                                   |
| Dockerfile Location      | `/Dockerfile`                                                                                                                                         |
| Replicas                 | `1`                                                                                                                                                   |
| Custom Docker Options    | `--device /dev/fuse --device /dev/net/tun --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined` |
| Persistent volume        | Destination `/code`, Source Path empty                                                                                                                |
| Health check             | `/health`                                                                                                                                             |
| Host CPU                 | x86-64-v3 or Arm64                                                                                                                                    |
| Proxy                    | Allow WebSockets and 8 MiB request bodies                                                                                                             |
| OIDC Public Client       | Off                                                                                                                                                   |
| OIDC Callback URL        | `/auth/callback`                                                                                                                                      |
| OIDC Logout Callback URL | `/`                                                                                                                                                   |

Never add `--privileged`, `SYS_ADMIN`, or the host's Docker or Podman socket.

**3. Set the environment variables.** Coolify sets `PORT` itself.

| Variable             | Required | Purpose                                                                              |
| -------------------- | -------- | ------------------------------------------------------------------------------------ |
| `OIDC_ISSUER_URL`    | Yes      | Issuer URL of the identity provider; it must support logout (`end_session_endpoint`) |
| `OIDC_CLIENT_ID`     | Yes      | Client ID                                                                            |
| `OIDC_CLIENT_SECRET` | Yes      | Client secret                                                                        |
| `SESSION_SECRET`     | Yes      | Random string of at least 32 characters                                              |
| `PUBLIC_ORIGIN`      | Yes      | Address in the browser without a path, such as `https://terminal.example.com`        |
| `TERMINAL_WORKDIR`   | No       | Where sessions start when none is open (default `/code`)                             |
| `TERMINAL_HOME`      | No       | Home directory (default `TERMINAL_WORKDIR`)                                          |
| `UPLOAD_LIMIT_MIB`   | No       | Largest upload per file in MiB (default `100`)                                       |
| `ELEVENLABS_API_KEY` | No       | Turns on dictation; the key needs access to Speech to Text                           |
| `NODE_ENV`           | No       | Default `production`                                                                 |

If you change the terminal paths, mount persistent storage over them.

**4. Deploy** and open your domain. The sign-in policy of the identity provider decides who gets in.

## Troubleshooting

| Problem                                   | Fix                                                                               |
| ----------------------------------------- | --------------------------------------------------------------------------------- |
| Stuck on "Connecting"                     | Allow WebSockets in the proxy; `PUBLIC_ORIGIN` must match the address bar exactly |
| Sign-in is rejected                       | Register `<PUBLIC_ORIGIN>/auth/callback` and check the access policy              |
| Logout is rejected                        | Register `<PUBLIC_ORIGIN>/` as the logout callback                                |
| App exits at startup                      | Check the required variables and that the issuer URL is reachable                 |
| `/dev/fuse` or `/dev/net/tun` unavailable | Load the kernel modules and copy the Custom Docker Options exactly                |
| User namespaces or proc mounts blocked    | Copy the Custom Docker Options exactly, then redeploy                             |
| x86-64-v3 error                           | Use a newer x86_64 host or an Arm64 host                                          |
| Build log mentions Railpack               | Set the Build Pack to Dockerfile                                                  |
| Dotfiles fail on the first start          | The container must be able to reach GitHub                                        |
| Dictation is not set up                   | Set `ELEVENLABS_API_KEY`, then redeploy                                           |
| Podman uses too much space                | `podman system df`, then `podman system prune`                                    |

## Development

Local setup, checks, and architecture are in [AGENTS.md](AGENTS.md).
