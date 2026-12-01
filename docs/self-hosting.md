# Self-hosting

InkTrace is a Node server, a small agent worker, PostgreSQL, and a TeX toolchain that runs in a sandbox. Nothing needs root except installing system packages.

## What you need

| | Version | Notes |
| --- | --- | --- |
| Linux | any recent | macOS works for development, but without the sandbox |
| Node | 22 or newer | |
| Docker with Compose | | runs PostgreSQL 16; or point `DATABASE_URL` at your own |
| TeX Live | 2025 or newer | a system install, or your own with `install-tl` (no root needed) |
| pandoc | 3.x | for Word import and export; the static release works |
| bubblewrap (`bwrap`) | | sandboxes LaTeX and pandoc; strongly recommended |
| Python 3 and [uv](https://docs.astral.sh/uv/) | | only for the face check used in signing |

## Install

```bash
git clone https://github.com/XuweiyiChen/InkTrace.git
cd InkTrace
npm install
scripts/dev-env.sh            # .env with random secrets; never overwrites an existing one
```

If TeX Live or pandoc are not on `PATH`, put their locations in `.env`:

```bash
INKTRACE_TEXLIVE_BIN=/opt/texlive/2026/bin/x86_64-linux
INKTRACE_PANDOC=/opt/pandoc/bin/pandoc
```

**Every language, and ACM papers.** If you own the TeX Live install, add language packs, fonts for Devanagari, Thai and Hebrew (Noto, checksums pinned), the ACM class with the fonts it expects (Libertine, Inconsolata, newtxmath, Libertinus Math), and the LuaTeX font index:

```bash
scripts/setup-tex.sh /opt/texlive/2026
```

**Signing.** Signatures and seals need a face check. Without it, nobody can sign. The script installs OpenCV in its own Python environment and downloads two small models (YuNet and SFace, checksums pinned):

```bash
scripts/setup-face.sh /opt/inktrace-face
```

Then set `INKTRACE_FACE_PYTHON=/opt/inktrace-face/venv/bin/python` and `INKTRACE_FACE_MODELS=/opt/inktrace-face/models`.

**Figures.** Figures are drawn by each figure's own `plot.py` with matplotlib, in the same sandbox as LaTeX. The script makes a Python environment with matplotlib and builds its font list once:

```bash
scripts/setup-figures.sh /opt/inktrace-figures
```

Then set `INKTRACE_FIGURE_PYTHON=/opt/inktrace-figures/venv/bin/python`. For Chinese, Japanese or Korean labels, install CJK fonts first (`apt install fonts-noto-cjk`).

## Run

```bash
scripts/run.sh up         # PostgreSQL, build the web app if needed, server, agent worker
scripts/run.sh status
scripts/run.sh logs 100
scripts/run.sh restart
scripts/run.sh down       # add --db to stop PostgreSQL too
```

The database schema is created and upgraded on start. After changing the web app, run `npm run build:web` before `restart`.

The server listens on `127.0.0.1:8787` only. To reach it from your laptop, use an SSH tunnel:

```bash
ssh -N -L 8787:127.0.0.1:8787 your-server
```

To serve real users, put it behind a reverse proxy with HTTPS. The camera only works on HTTPS or localhost. Live editing uses a WebSocket at `/v1/rooms`; with Caddy, for example:

```text
inktrace.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

## Configuration

All settings live in `.env`.

| Variable | Default | What it does |
| --- | --- | --- |
| `INKTRACE_PORT`, `INKTRACE_HOST` | `8787`, `127.0.0.1` | where the server listens |
| `DATABASE_URL` | | PostgreSQL connection |
| `INKTRACE_SECRET` | | signs login tokens; keep it secret, changing it logs everyone out |
| `INKTRACE_WORKER_TOKEN` | | shared by the server and the agent worker |
| `INKTRACE_SERVER_URL` | `http://127.0.0.1:8787` | where the worker finds the server |
| `INKTRACE_DATA_DIR` | `./data` | files, PDFs, builds, uploaded originals, signing photos |
| `INKTRACE_TEXLIVE_BIN`, `INKTRACE_PANDOC` | from `PATH` | the TeX toolchain |
| `INKTRACE_SANDBOX` | `bwrap` when installed | `none` turns the sandbox off; development only |
| `INKTRACE_COMPILE_TIMEOUT` | `240` | seconds per compile; tagged LuaLaTeX papers can take a minute or two |
| `INKTRACE_FAST_PREVIEW` | on with bwrap | `0` turns off [fast preview](architecture.md#fast-preview) of LuaLaTeX projects; it keeps memory per open project (a long tagged paper: one to two GB, capped at 30% of the machine's) |
| `INKTRACE_FACE_PYTHON`, `INKTRACE_FACE_MODELS` | | face check for signing |
| `INKTRACE_FIGURE_PYTHON` | | Python with matplotlib, for figures |
| `INKTRACE_GITHUB_CLIENT_ID` | | a GitHub OAuth app's client ID with device flow on: people sign in with GitHub instead of pasting a token |
| `INKTRACE_GITHUB_CLIENT_SECRET` | | that app's client secret: people sign in on GitHub's website and come straight back (the app's callback URL must be `https://<your address>/v1/github/callback`) |
| `INKTRACE_ALLOW_PRIVATE_MODELS` | off | `1` lets people's keys point at plain HTTP or private addresses (a lab's own model server); keep off on a public server |
| `INKTRACE_TZ` | `Asia/Shanghai` | time zone for signing times and filled-in dates |
| `INKTRACE_AGENT_STEP_MS` | `700` | pause between agent edits, so people can follow along |
| `INKTRACE_AGENT_MODEL` | first one found | the default model, as `source` or `source:model`, e.g. `claude-code:sonnet`, `ollama:qwen3:32b` |
| `INKTRACE_AGENT_MODELS` | on | `off`: the server offers no model of its own; people use their own keys or computers |
| `INKTRACE_CLAUDE_BIN`, `INKTRACE_CODEX_BIN` | `PATH`, `~/.local/bin` | where the agent command lines are |
| `INKTRACE_OLLAMA_URL` | `http://127.0.0.1:11434` | an Ollama server |
| `INKTRACE_LLM_BASE_URL`, `INKTRACE_LLM_API_KEY`, `INKTRACE_LLM_NAME` | | any OpenAI-compatible server (vLLM, SGLang, LM Studio) |
| `INKTRACE_DEV_LOGIN` | off | name-only login for local demos and tests; never on a shared server |
| `INKTRACE_TRUST_PROXY` | off | `1` behind a reverse proxy on the same machine: client addresses come from `X-Forwarded-For` |
| `INKTRACE_REGISTRATION` | `open` | `invite`: sign-up only with an invite code or a project's invite link; `closed`: no sign-up. The first account can always register |
| `INKTRACE_ADMINS` | | more logins, comma-separated, that may make invite codes; the first account always can |

## The agent's model

Each person brings their own model, so the server pays for nothing and needs no account of its own:

- **The agent on their computer.** The [desktop app](user-guide.md#desktop-app) runs it in the background (one click in the model menu; **Change server…** in its tray menu points it at your server). Or they run `npm run agent -- --server https://… --token itk_…` from a checkout of InkTrace, with the token from **My connections**. It uses whatever that computer has (Claude Code, Codex, Ollama), takes only that person's tasks for "my computer", and reports its models every 20 seconds.
- **Their API key** (Anthropic, OpenAI, OpenRouter, or an OpenAI-compatible service). Keys are encrypted with a key derived from `INKTRACE_SECRET` (AES-256-GCM), handed only to the server's agent worker while that person's task runs, and never sent back to a browser. Addresses must be public HTTPS unless `INKTRACE_ALLOW_PRIVATE_MODELS=1`.

A server can also offer models of its own to everyone. Like [The Harness](https://github.com/EvolvingLMMs-Lab/the-harness), it takes them from what the machine already has. Any one of these is enough; the server log lists what it found at start (`agent models`). `INKTRACE_AGENT_MODEL` sets the server's default (for example `claude-code`), a project owner can set a project default, and each person can switch models for their own requests from the chat.

| Source | How to set it up | Where the text goes |
| --- | --- | --- |
| **Claude Code** | install it and sign in once as the user that runs InkTrace (`claude`) | Anthropic, under that account's plan |
| **Codex** | install it and run `codex login` as that user | OpenAI, under that account's plan |
| **Ollama** | run Ollama and pull a model (`ollama pull qwen3:32b`); small models edit poorly | stays on the server |
| **OpenAI-compatible server** | set `INKTRACE_LLM_BASE_URL` (vLLM, SGLang, LM Studio …) | stays on the server if the address is local |

Which models are offered: Claude Code has no command that lists them, so the server asks each current Claude model (and any your Claude Code settings name) for one word, once at start and again on **Detect again**, and greys out the ones the account can't use. That costs a fraction of a cent. Codex models come from `codex debug models`, with the efforts each one has.

An agent command line is used only as a model. Each call runs in an empty temporary folder with a minimal environment (no database address, no tokens), with no tools: Claude Code gets `--tools ""`, no MCP servers and no user settings or hooks; Codex runs with its shell switched off in a read-only sandbox. Nothing is kept between calls. The edits come back as JSON and go through the same checks as every other agent write.

The agent sends the relevant files, or the selected passage, only when someone asks it to do something. The chat says where the text went.

## The desktop app

`apps/desktop` is a [Tauri](https://tauri.app) app: a window on the InkTrace server and the agent (`services/agent-worker`, bundled with an official Node build from nodejs.org into one program) as a background process. It opens inktrace.org until someone changes the server in its tray menu. To build it on your machine (Node 22, Rust via rustup, and on Linux WebKitGTK 4.1):

```bash
npm ci && npm ci --prefix apps/desktop
cd apps/desktop && npx tauri build      # installers under src-tauri/target/release/bundle/
```

Installers for every system come from `.github/workflows/desktop.yml`: push a tag like `desktop-v0.2.0` (with the same version in `apps/desktop/src-tauri/tauri.conf.json`) and it attaches them to a draft release to publish. The app checks GitHub's releases twice a day and says in its tray when a newer `desktop-v…` is out.

## Put it online

For other people to use InkTrace you need a server of your own, a domain name, and HTTPS. Browsers only allow the camera on HTTPS, so signing needs it too.

**One command.** On a fresh Ubuntu 24.04 server, as root, `scripts/deploy/setup-server.sh` does all of the steps below: packages, TeX Live with every language pack, pandoc, the face check, matplotlib for figures, a database, systemd services, Caddy with HTTPS, a firewall and nightly backups. It sets sign-up to invite-only: the first account is yours, and everyone else signs up with an invite code you make (avatar menu → **Invite codes**) or a project's invite link. The server offers no model of its own: people use their keys or their computers. `INKTRACE_SERVER_AGENT=1` also installs Claude Code for everyone to use.

```bash
curl -fsSL https://raw.githubusercontent.com/XuweiyiChen/InkTrace/main/scripts/deploy/setup-server.sh -o setup.sh
sudo bash setup.sh inktrace.example.org    # or with no domain yet: sudo bash setup.sh   (uses <ip>.sslip.io)
# only with INKTRACE_SERVER_AGENT=1: sudo -iu inktrace claude   (sign the server's Claude Code in once)
```

It takes 20 to 45 minutes, mostly TeX Live. Run it again to update. The steps it takes, if you'd rather do them by hand:

1. **A server.** A cloud VM with Ubuntu 24.04, 4 vCPUs, 8–16 GB of memory and 80 GB of disk is plenty for a research group (TeX Live alone takes about 5 GB, and each compile uses one core). Any provider works (Hetzner, DigitalOcean, AWS Lightsail and so on), or ask your university's research computing for a VM, which also keeps papers and faces on campus. For users in mainland China, a mainland server needs an ICP filing for its domain; a Hong Kong or Singapore region does not.
2. **A domain.** Buy one from any registrar, and add an `A` record pointing `inktrace.example.org` at the server's address.
3. **Install InkTrace** as above, as an ordinary user, listening on `127.0.0.1`. Set `INKTRACE_TRUST_PROXY=1` in `.env`.
4. **HTTPS in front.** [Caddy](https://caddyserver.com) gets and renews the certificate by itself and passes WebSockets through. Its whole configuration (`/etc/caddy/Caddyfile`):

   ```text
   inktrace.example.org {
       reverse_proxy 127.0.0.1:8787
   }
   ```

   Open ports 80 and 443 in the firewall, and nothing else besides SSH.
5. **The agent's model.** Nothing to do: people bring their own. To offer one to everyone, sign in to Claude Code (or Codex) as the user that runs InkTrace, or run a local model, preferably under an account that belongs to your group rather than a personal plan.
6. **Run it** with `scripts/run.sh up`, or as systemd services, and set up the backups below.

To show it to someone for an hour without a server, `cloudflared tunnel --url http://localhost:8787` prints a temporary `trycloudflare.com` address. Don't do this from a shared machine, and don't use it with real papers or faces.

## Your data

- **PostgreSQL** holds the projects: every edit with its author, sessions, tasks, receipts, members, invite links (hashed), chat, and the signing evidence chain.
- **`INKTRACE_DATA_DIR`** holds binary files (by checksum), the last few PDFs, build folders, uploaded originals, exports, and the photos taken for signing.

Back up both together, for example a nightly `pg_dump` and a copy of the data directory. A deleted project stays in its owner's Trash; nothing is purged automatically.

## Security and privacy

- **Sandbox.** Every LaTeX and pandoc run happens in bubblewrap. It has no network, sees TeX Live and pandoc read-only, and can write only its own job folder. Time, memory, file size and open files are capped. Shell escape is off, and the project's own `latexmkrc` is ignored.
- **Accounts.** Passwords are hashed with scrypt. Login sessions can be revoked, and logins are rate-limited per account and per address. Every request and every live connection is checked against the person's role.
- **Faces are sensitive personal data.** People must agree before enrolling. Photos are used only to check who is signing, and only the signer and the project owner can see them. Run InkTrace on a machine you control, over HTTPS. Don't put it on a shared login server, and tell your users how long you keep the photos.
- **The agent's model.** With Claude Code or Codex, the text the agent works on is sent to Anthropic or OpenAI under the signed-in account. Use a local model (Ollama, vLLM) if your papers must stay on the server, or set `INKTRACE_AGENT_MODELS=off`. A collaborator's text could try to instruct the model; that is why the model has no tools and can only return edits, which people review or can revert.
- **GitHub.** People's GitHub tokens are encrypted like their API keys and used only to sync projects they may edit. Members without a token of their own sync through the account of the person who linked the project, but only with that one repository and branch. Prefer fine-grained tokens limited to the repositories being synced. For **Sign in with GitHub**, create an OAuth app on GitHub (Settings → Developer settings → OAuth Apps) with the callback URL `https://<your address>/v1/github/callback` and device flow on. With `INKTRACE_GITHUB_CLIENT_ID` alone, people sign in by entering a code on github.com; add `INKTRACE_GITHUB_CLIENT_SECRET` (keep it in `.env`, mode 600) and they approve on GitHub and come straight back, then pick a repository from a list. The sign-in is tied to the browser that started it, so a link from someone else cannot attach your GitHub to their account.
- **Figures** run each project's own Python (`plot.py`) in the same sandbox as LaTeX: no network, read-only system, only its job folder writable, with time and memory limits.
- **Signing records** are hash-chained, so changing a stored record breaks the chain and shows up in the panel. The chain proves the records weren't edited afterwards. It is not a qualified electronic signature.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| LuaLaTeX: "no writeable cache path" or fonts "not loadable" | Run `scripts/setup-tex.sh` (it builds the font index), and keep InkTrace up to date: each compile gets its own font cache |
| Missing characters in Hindi, Thai or Hebrew | `scripts/setup-tex.sh` installs the fonts |
| acmart: "You do not have the libertine package installed" (or inconsolata, newtxmath) | `scripts/setup-tex.sh` installs them; without them the paper is set in fallback fonts |
| A big paper stops with "compile timed out" | Raise `INKTRACE_COMPILE_TIMEOUT` |
| `acmart.cls` or `\input{src/…}` not found | Update: InkTrace now compiles from the folder the main file's paths are written from |
| Nobody can sign | Set up the face check (see Install) and restart |
| The camera doesn't open | Use HTTPS, or `localhost` through an SSH tunnel |
