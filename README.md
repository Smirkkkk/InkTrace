<h1 align="center">InkTrace</h1>

<p align="center"><strong>Write LaTeX together, with people and an agent, and always know who wrote what.</strong></p>

<p align="center">
  <a href="#try-it">Try it</a> &nbsp;·&nbsp;
  <a href="docs/user-guide.md">User guide</a> &nbsp;·&nbsp;
  <a href="docs/self-hosting.md">Self-hosting</a> &nbsp;·&nbsp;
  <a href="docs/architecture.md">How it works</a> &nbsp;·&nbsp;
  <a href="README.zh-CN.md">中文</a>
</p>

<p align="center"><img src="docs/readme/workspace.png" alt="The InkTrace workspace: LaTeX source on the left, the compiled PDF on the right with each author's text marked in their color, and the agent chat under the editor" width="960"></p>

InkTrace is an online LaTeX editor for papers, contracts and bids that several people write together, sometimes with an AI agent. Everyone edits the same source in the browser and sees the PDF update. Every character is recorded with the person who wrote it. When the agent writes, the change is recorded under the person who asked it to.

You can stop the agent at any moment and take back one of its tasks, or a single change, without losing what your co-authors wrote in between. Contracts and bids add one more step: a signature or seal goes in only after a live face check of the signer, and every signature leaves a record that shows if anyone altered it later.

## What you can do

- **Write together.** LaTeX source with live cursors, compile to PDF in the browser, upload a `.zip` or `.tex`, or import Word and export back to Word.
- **Hand work to the agent, and review every change.** Ask in your own words ("shorten the abstract to 150 words"), select a passage first, or hand it a warning from the log. The model is your own: the Claude Code, Codex or Ollama on your computer, or your API key (Anthropic, OpenAI, OpenRouter, any OpenAI-compatible service). In **Review** mode each change waits, word by word, until someone accepts it, rejects it, or rejects it with a comment for the agent to try again. In **Edit directly** mode it writes straight in. Either way you can stop it, or revert a task or one change.
- **Make figures from data.** A figure is its data as JSON plus the Python (matplotlib) that draws it, built to PDF on the server. Edit the table like a spreadsheet, drag a point or the legend, double-click a label to retype it; the preview is the real output. The agent can build a whole figure from numbers you give it, and checks that it builds.
- **Sync with GitHub.** Link a project to a repository (or one folder of it), pull commits in, push your changes as one commit. Everyone in the project syncs, like collaborators on the repository.
- **See who wrote what.** Text is colored by author in the source and on the PDF; hover a passage in the PDF to see who wrote it and in which task.
- **Sign contracts and bids.** Signature, seal and date blanks are found automatically. Draw, type or upload a signature. Each signature, seal or undo needs the signer's face, and the signing record is hash-chained.
- **Share and manage projects.** Invite people with a link or by username, as owner, editor, signer or viewer. Deleted projects go to a Trash you can restore from.
- **Use the desktop app.** InkTrace for Windows, macOS and Linux, with the agent built in: it runs in the background with your computer's Claude Code, Codex or Ollama, with nothing to install or type. [Download it](https://github.com/XuweiyiChen/InkTrace/releases/latest).
- **Use your language.** The interface comes in 17 languages, and documents can be in any script: Chinese, Japanese, Korean, Arabic and Hebrew (right to left), Hindi, Thai, Cyrillic, Greek, Latin.

## Try it

You need Linux or macOS with **Node 22**, **Docker** (for PostgreSQL), **TeX Live** and **pandoc**. Linux also wants **bubblewrap**, which sandboxes LaTeX.

```bash
git clone https://github.com/XuweiyiChen/InkTrace.git
cd InkTrace
npm install
scripts/dev-env.sh        # writes .env with random secrets
npm start                 # database, server and agent worker
```

Open <http://localhost:8787>, create an account, then **New project → Sample project**. In the chat under the editor, click **method → analytical framework** and watch the agent work; then click **Revert**.

Optional steps:

```bash
scripts/setup-tex.sh /path/to/texlive     # language packs and fonts for every script
scripts/setup-face.sh /path/to/face       # face check for signing (OpenCV + two small models)
scripts/setup-figures.sh /path/to/figures # figures from data and code (matplotlib)
```

[Self-hosting](docs/self-hosting.md) covers configuration, running on a server, and keeping data safe.

## How it works

```text
browser (editor + PDF) ─┐
agent worker            ├── live sync ──▶ server ──▶ PostgreSQL: every edit, who made it, tasks, receipts
another browser ────────┘                   │
                                            └──▶ sandbox: LaTeX compile, Word ↔ LaTeX (no network)
```

- **One shared source.** A project is a set of files kept in a CRDT (Yjs) on the server. The PDF and the Word export are made from it, never written back.
- **The server knows who is typing.** Each connection gets a write identity bound to a person or to one agent task, so authorship can't be forged.
- **The agent is just another writer.** It gets a one-time session per task, which is how stopping and reverting can be exact.
- **Compiles run in a sandbox,** with no network, a read-only TeX Live, and limits on time and memory.

More in [How it works](docs/architecture.md).

## Status

InkTrace is in active development and runs on a test server. Not done yet:
- an agent backed by a language model (today it does find-and-replace),
- comments that become tasks,
- latexdiff redlines and SyncTeX.

Signing is not a certificate-based legal e-signature, and there is no liveness check yet. Don't put real contracts or real faces on a shared machine.

## Documentation

- [User guide](docs/user-guide.md): projects, the editor, the agent, authorship, signing, sharing, languages
- [Self-hosting](docs/self-hosting.md): install, configuration, security and privacy
- [How it works](docs/architecture.md): the data model, identities, revert, the sandbox
- [Translating](docs/translating.md): how interface languages work and how to add one
- [Feature checklist](docs/features.md) (Chinese): every feature with its status and how it was verified
- [Design notes](docs/spec/) (Chinese): the product and technical spec, with redlines between versions

## Development

```bash
npm test               # unit, protocol and end-to-end tests (real compiles when TeX Live is set up)
npm run test:e2e       # browser tests of the web app, against a running server (uses the Chrome on this computer)
npm run typecheck
npm run dev:web        # Vite dev server; /v1 is proxied to :8787
node packages/i18n/scripts/extract.mjs --check   # interface messages vs. every language
```

```text
apps/web                 the browser app (CodeMirror, pdf.js)
services/server          live sync, REST API, accounts, TeX toolchain, signing
services/agent-worker    the agent: claims a task, edits through a one-time session, commits receipts
packages/document-core   the shared document model: files, authorship, revert, LaTeX helpers
packages/i18n            interface languages and their message catalogs
scripts/                 setup and run scripts
```

## License

[AGPL-3.0](LICENSE). If you run a modified InkTrace as a service, you must offer its source to your users.
