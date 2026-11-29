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
| `INKTRACE_FACE_PYTHON`, `INKTRACE_FACE_MODELS` | | face check for signing |
| `INKTRACE_TZ` | `Asia/Shanghai` | time zone for signing times and filled-in dates |
| `INKTRACE_AGENT_STEP_MS` | `700` | pause between agent edits, so people can follow along |
| `INKTRACE_AGENT_MODEL` | first one found | the default model, as `source` or `source:model`, e.g. `claude-code:sonnet`, `ollama:qwen3:32b` |
| `INKTRACE_AGENT_MODELS` | on | `off` gives the agent no model (find and replace only) |
| `INKTRACE_CLAUDE_BIN`, `INKTRACE_CODEX_BIN` | `PATH`, `~/.local/bin` | where the agent command lines are |
| `INKTRACE_OLLAMA_URL` | `http://127.0.0.1:11434` | an Ollama server |
| `INKTRACE_LLM_BASE_URL`, `INKTRACE_LLM_API_KEY`, `INKTRACE_LLM_NAME` | | any OpenAI-compatible server (vLLM, SGLang, LM Studio) |
| `INKTRACE_DEV_LOGIN` | off | name-only login for local demos and tests; never on a shared server |

## The agent's model

Like [The Harness](https://github.com/EvolvingLMMs-Lab/the-harness), InkTrace takes the model from what the server already has. Any one of these is enough; the server log lists what it found at start (`agent models`). `INKTRACE_AGENT_MODEL` sets the server's default (for example `claude-code`), a project owner can set a project default, and each person can switch models for their own requests from the chat.

| Source | How to set it up | Where the text goes |
| --- | --- | --- |
| **Claude Code** | install it and sign in once as the user that runs InkTrace (`claude`) | Anthropic, under that account's plan |
| **Codex** | install it and run `codex login` as that user | OpenAI, under that account's plan |
| **Ollama** | run Ollama and pull a model (`ollama pull qwen3:32b`); small models edit poorly | stays on the server |
| **OpenAI-compatible server** | set `INKTRACE_LLM_BASE_URL` (vLLM, SGLang, LM Studio …) | stays on the server if the address is local |

An agent command line is used only as a model. Each call runs in an empty temporary folder with a minimal environment (no database address, no tokens), with no tools: Claude Code gets `--tools ""`, no MCP servers and no user settings or hooks; Codex runs with its shell switched off in a read-only sandbox. Nothing is kept between calls. The edits come back as JSON and go through the same checks as every other agent write.

The agent sends the relevant files, or the selected passage, only when someone asks it to do something. The chat says where the text went.

## Your data

- **PostgreSQL** holds the projects: every edit with its author, sessions, tasks, receipts, members, invite links (hashed), chat, and the signing evidence chain.
- **`INKTRACE_DATA_DIR`** holds binary files (by checksum), the last few PDFs, build folders, uploaded originals, exports, and the photos taken for signing.

Back up both together, for example a nightly `pg_dump` and a copy of the data directory. A deleted project stays in its owner's Trash; nothing is purged automatically.

## Security and privacy

- **Sandbox.** Every LaTeX and pandoc run happens in bubblewrap. It has no network, sees TeX Live and pandoc read-only, and can write only its own job folder. Time, memory, file size and open files are capped. Shell escape is off, and the project's own `latexmkrc` is ignored.
- **Accounts.** Passwords are hashed with scrypt. Login sessions can be revoked, and logins are rate-limited per account and per address. Every request and every live connection is checked against the person's role.
- **Faces are sensitive personal data.** People must agree before enrolling. Photos are used only to check who is signing, and only the signer and the project owner can see them. Run InkTrace on a machine you control, over HTTPS. Don't put it on a shared login server, and tell your users how long you keep the photos.
- **The agent's model.** With Claude Code or Codex, the text the agent works on is sent to Anthropic or OpenAI under the signed-in account. Use a local model (Ollama, vLLM) if your papers must stay on the server, or set `INKTRACE_AGENT_MODELS=off`. A collaborator's text could try to instruct the model; that is why the model has no tools and can only return edits, which people review or can revert.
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
