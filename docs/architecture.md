# How it works

Three promises shape InkTrace. This page explains how each one is kept.

1. Every character has an author you can trust.
2. You can stop the agent, and take back exactly what it did, without hurting anyone else's work.
3. A signature can be traced to a person, a moment and a version of the document.

## The pieces

```text
browser (CodeMirror + pdf.js) ─┐
agent worker (a Yjs client)    ├── y-websocket ──▶ room server ──▶ PostgreSQL: update log, sessions, identities, tasks, receipts, signatures
another browser ───────────────┘                     │
                                                     ├──▶ blob store: images and other binary files, by sha256
                                                     └──▶ TeX toolchain in bubblewrap: latexmk, pandoc
```

| Folder | Role |
| --- | --- |
| `packages/document-core` | the document model, shared by everyone: files, authorship, revert plans, LaTeX helpers, signature spots, engine detection |
| `services/server` | the room server, REST API, accounts and roles, TeX toolchain, signing and evidence |
| `services/agent-worker` | the agent: claims a task, opens a one-time session, edits, commits receipts |
| `apps/web` | the browser app |
| `packages/i18n` | interface languages |

## One shared source

A project is one **room**: a Yjs document with

- `files`: a map from a stable file id to `{ path, text }` for text files, or `{ path, blob: { sha256, bytes, mime } }` for binary ones;
- `meta`: the main file and the preferred engine.

The room is the only place text lives. The PDF, the Word export, the outline and the search index are all derived from it and never written back. File ids are stable, so renaming a file keeps its history and authorship.

## Authorship you can trust

Yjs gives every inserted character an item id `(client, clock)`. InkTrace makes the **client** part mean something:

- Each connection belongs to a **session**: a person, or one agent task. The server hands out sessions after checking the person's role.
- The first write from a session binds its Yjs client id to that session. A write that uses someone else's client id closes the connection.
- Read-only sessions (signers and viewers) are closed if they try to write at all.
- The server's own writes, such as imports, uploads, reverts and signatures, go through a session too, so they are attributed like everything else.

Authorship of any character is then a lookup: item id → client → session → person (or task → the person who assigned it). That is what colors the source, what the PDF hover shows, and what the history lists.

To place source text on the PDF, InkTrace projects the source to the text a reader would see. It then finds that text in the PDF's text layer, using a little context on each side to pick the right occurrence.

## Stop and revert

An agent task gets a fresh session. Every operation it performs is checked against a **precondition**, namely the text it expects to find, and leaves a **receipt** recording the items it inserted and deleted.

- **Stop** revokes the task's sessions. The server refuses anything they send afterwards; nothing depends on the agent cooperating.
- **Revert** works on item ids, not on a text diff. It deletes the task's characters that are still visible, and puts back the characters the task deleted, in the same place. Characters written by other people are never touched, even if they sit inside the agent's text; those spots are flagged for review.

The tests replay hundreds of random interleavings of agent and human edits and check that a revert never removes a human's character.

## The agent and its model

The agent worker claims one task at a time. Find and replace needs no model. Any other request becomes an `edit` task: the worker puts the request, the selected passage or the compile message, and as many project files as fit into one prompt, and asks the model for JSON: a short reply and a list of edits, each an exact `find` → `replace` in one file. Models come from `packages/models`: a signed-in Claude Code or Codex run with no tools, Ollama, an OpenAI-compatible server, or a person's own API key. Edits that don't match the text, or fall outside a selection, are dropped. The answer can also hold new files (a figure's `data.json` and `plot.py`); they are created as operations with receipts, and a revert deletes them again.

Where a task runs depends on its model. Tasks for a person's key run on the server's worker, which fetches the key (sealed with AES-256-GCM under a key derived from the server secret) only while that task runs. Tasks for "my computer" wait for that person's own worker: `npm run agent` on their machine, signed in with a personal token whose hash is stored. It claims only that person's tasks, uses the models that machine has, and reports them in a heartbeat. The desktop app (`apps/desktop`, Tauri) runs the same agent as a background process: the server's page asks the server for that person's agent token and hands it to the app, which keeps it in a file only that account can read and restarts the agent when it stops. The page may call the app only from the server it was set to, and the app opens other sites in the browser.

## Review

In review mode the worker writes nothing. It hands the edits to the server, which finds each `find` in the live text (exactly, or allowing different spacing) and splits it into pieces with a word-level diff (`Intl.Segmenter`, so Chinese and Japanese split into words). Each piece is stored as a **proposal** with Yjs relative positions for its start and end, so it follows other people's typing. A proposal is **stale** when the text between its anchors no longer reads as the original.

- **Accept** is one server-side write under a fresh session of the agent task, with a receipt, exactly like a direct agent write; the proposal records who accepted it. So authorship, the PDF hover, stop and revert work the same for reviewed and direct edits.
- **Reject with a comment** starts a `revise` task: the model sees its old proposal, the comment and the paragraph as it is now, and proposes again. The new proposal replaces pending ones it overlaps.
- **Stop** and **Revert** discard proposals that were not decided.

## Figures

A figure is a folder `figures/<name>/` with `data.json` (columns, rows, and the look) and `plot.py`, both ordinary text in the shared document. The server builds a figure by copying the folder into a job directory and running `python plot.py` in the same bubblewrap sandbox as LaTeX, with a matplotlib environment bound read-only. Builds are cached by the hash of the folder's files. The standard `plot.py` also writes a PNG preview and the layout: where the title, labels, legend and every data point landed, in fractions of the figure, plus the axes' limits and scales.

The figure editor sends its current `data.json` to be built, so the preview is the real output, and uses the layout to make the picture editable: a dragged point is turned back into a value through the axes' scale, a dragged legend into anchor coordinates. Every change is a minimal line edit to `data.json` in the Yjs document, so collaboration, authorship, review and GitHub treat figures like any text. Before each compile the server rebuilds figures whose files changed and writes the PDF into the project (one system write per figure, only when the bytes differ; the PDF metadata has no dates, so the same input gives the same file). When the agent touches a figure, the worker builds its version before handing the edits over, and sends a failure back to the model, twice at most.

## GitHub

A project can follow one branch of a GitHub repository, optionally one folder of it, through GitHub's REST API with a person's token; nothing is cloned. Files are compared by git blob hash, so only changes travel. The link stores the commit last synced and each file's hash at that commit.

- **Pull** compares GitHub's tree, the project, and the last synced hashes. Files GitHub changed alone are taken; files both changed are merged line by line (a three-way merge over a Myers diff), and lines both sides changed keep InkTrace's version and are listed as conflicts. All of it is one system write, applied as line edits so untouched lines keep their authors.
- **Push** refuses while there are conflicts or when GitHub moved since the last sync. It uploads the changed files as blobs, builds a tree on top of the last one, commits with the pusher as author (their GitHub identity when they connected one) and a message listing who wrote and which agent tasks ran, and moves the branch forward only (never a force push).

## Compiling

The server writes the project to a build folder and runs `latexmk` inside **bubblewrap**:

- **No network.** TeX Live and pandoc are mounted read-only, and only the job folder is writable. Time, memory and file size are limited, and shell escape is off.
- **The engine:**
  - a `% !TeX program = …` line wins, including the `-dev` formats;
  - otherwise a package that needs a particular engine (`\RequireLuaTeX`, `luatexja`, `fontspec` on pdfLaTeX …) decides;
  - otherwise the project setting.
- **The folder:** InkTrace counts which folder the main file's `\input`, `\documentclass`, `\bibliography` and graphics paths resolve from (the project root, or the main file's own folder), runs there, and searches the other one too.
- **Fonts and caches.** LuaTeX reads a shared font index from the TeX tree, built by `scripts/setup-tex.sh`, and writes its per-run cache into the job folder.

Results are cached by the content of the project, and one document compiles at a time. Each PDF keeps its SyncTeX file next to it, so a point on a page leads back to a file and line: the server runs `synctex edit` in the same sandbox and maps the path back into the project.

### Fast preview

A LuaLaTeX project's compile keeps snapshots of TeX: LuaTeX loads `assets/tex/inktrace-snap.lua` first, which forks the running TeX at `\begin{document}` and about every second of typesetting after that. Each copy waits in the sandbox. When the text changes, the server finds the newest copy that has not read the changed text yet and tells it to go on with the new text, into its own folder. It stops as soon as a page and everything TeX will build on (registers, material read but not on a page yet, float queues, marks, where every file is read) match the original run again. Only the pages in between are sent, as a small PDF made with qpdf; the browser puts them in place of the old ones. A one-word change in a 43-page tagged paper shows in about two seconds instead of forty.

The whole compile still runs behind it and is what counts: its pages carry fingerprints, and when they match what a preview showed, nothing is downloaded again. Changes near definitions (`\newcommand`, `\setlength`, `\usepackage` …), to images or packages, or before `\begin{document}` go straight to the whole compile. The document cannot reach the forking code: without shell escape, LuaTeX's startup empties the `ffi` library right after the script has taken what it needs. Snapshots need the bubblewrap sandbox and Linux, and hold memory: the most recent project keeps its own, others are dropped beyond 30% of the machine's memory.

Word import runs pandoc with a custom template and a Lua filter. The document's language is read from its script and from Word's `w:lang` tags, and the LaTeX setup matches it (see [Languages](user-guide.md#languages)). Word export uses the original `.docx` as the style reference when there is one.

## Signing

`findSignSpots` scans the source for labels like "Signature:", "Seal:" or "Date:", in all the interface languages, followed by a blank (underscores, `\underline{\hspace{…}}`, a rule, or the end of a line). It uses the same rules on the server, in tests and in the browser.

Signing a spot is one server-side write, made as the signer:

1. The fresh photo is checked for quality: exactly one face, large enough, sharp, well lit. It is then compared with the enrolled face using OpenCV YuNet and SFace, and a cosine similarity of 0.42 or more is a match.
2. The image is stored, and `\InkSign{image}{name · time · record}` (or `\InkStamp` for a seal) replaces the blank. A following date blank gets `\InkDate{…}`, written the way the document's language writes dates.
3. A record goes into the evidence table: who, when (in UTC and local time), the face score, the photo's hash, the document's hash, the spot, the client address, and the hash of the previous record. Its own hash covers all of these.

Undoing a signature is a new record, not a deletion. Verifying the chain recomputes every hash from the first record on.

## Languages

Interface text is written in Chinese in the code, as `tr('…')` in the browser and `L('…')` on the server. The Chinese text is the key into one JSON catalog per language. The server keeps messages as keys with parameters until it knows who is reading: an error, an agent reply or a compile message is rendered in each reader's language, and the key also serves as a stable `code` for programs. See [Translating](translating.md).
