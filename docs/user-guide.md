# User guide

This guide walks through InkTrace the way you would use it: start a project, write, bring in the agent, check who wrote what, sign, and share. Button names are as they appear in the English interface.

## Your account

Register with your **real name**: it appears on everything you write and sign. You log in with your username or email. After five wrong passwords in a row, the account is locked for 15 minutes.

The avatar menu (top right) holds **Enroll your face** (needed before you can sign), the **language** picker, **Change password** and **Sign out**. The language follows your browser until you pick one.

**Invite codes.** On an invite-only server (the usual setup), people sign up with an invite code or a project's invite link. The server's admin (the first account) finds **Invite codes** in the avatar menu: choose how many, how many accounts each code may make, how long they last and a note, then copy a code or its sign-up link (it opens sign-up with the code filled in). The list shows who signed up with each code; a revoked code stops working, and accounts already made with it stay.

## Desktop app

The desktop app is InkTrace for Windows, macOS and Linux with the agent built in: it runs in the background with this computer's Claude Code, Codex or Ollama, so "my computer" works with nothing to install or type. Download it from the [latest release](https://github.com/XuweiyiChen/InkTrace/releases/latest) (`.dmg` for macOS, `-setup.exe` for Windows, `.AppImage` or `.deb` for Linux).

**First open.** The installers are not code-signed yet, so the system asks once. On macOS, drag InkTrace into Applications and open it; if macOS says it cannot verify the developer, open **System Settings → Privacy & Security** and click **Open Anyway**. On Windows, SmartScreen's "Windows protected your PC": **More info → Run anyway**. On Linux, make the AppImage executable (`chmod +x`), or install the `.deb`.

**Using it.** It opens inktrace.org; sign in as usual. Then pick **Use the agent on this computer** in the agent's model menu (or in **My connections**): that is all it takes, and the model menu shows this computer's models. Closing the window keeps the agent running; the tray (menu bar) icon opens InkTrace again, pauses the agent, starts the app at login, changes the server (for a server of your own) and quits. When a newer version is out, the tray says so.

## Projects

**New project** offers:

| Choice | What you get |
| --- | --- |
| Sample project | A short paper split over several files, for trying the agent |
| Upload… | A Word file (`.docx`, converted to LaTeX), a LaTeX project (`.zip`) or a single `.tex` |
| Import from GitHub… | A repository, or one folder of it, linked so you can keep pulling and pushing (see [GitHub](#github)) |
| Contract (sample), Bid (sample) | Documents with signature and seal blanks, for trying signing |
| Blank project | One `main.tex`, set up for your interface language: document class, fonts and compiler |

Chinese interfaces get Chinese samples; all other languages get English ones.

**Uploading a LaTeX project.** InkTrace finds the main file: it prefers `main.tex`, then names like `paper.tex`, and passes over `sample-*.tex` and templates. It also reads the engine from a `% !TeX program = lualatex` line, or from packages that need one (`\RequireLuaTeX`, `fontspec`, `ctex` …). If your project builds from its root, as with `latexmk src/main.tex`, InkTrace compiles from the root too.

**Importing Word.** The text, headings, lists, tables, footnotes, equations and images come across. Text boxes and some table styles don't. InkTrace detects the document's language and sets up LaTeX for it. The original file is kept: you can download it, and Word exports reuse its styles.

The list has filters **All projects**, **Created by me**, **Shared with me** and **Trash**. Each row's **⋯** menu has **Share** and either **Delete** (owners) or **Leave project** (everyone else).

## Writing

The workspace has three columns. Each side column can be hidden.

- **Left:** **Files** (new, upload, rename, delete, **Set as main file**) and the **Outline**, which follows `\input` and `\include`.
- **Middle:** the LaTeX source, with the **Agent chat** under it. The view switch at the top shows **Source**, **Split** or **PDF**.
- **Right:** **Signing**, **Attribution**, **History** and **Members**.

**From the PDF to the source.** Press and hold, double-click, or ⌘/Ctrl-click anywhere on the PDF, and the editor jumps to the line it came from (SyncTeX), in whichever file that is. This works for text, formulas and tables alike.

Edits save as you type, and everyone sees everyone's cursor. Two seconds after you stop typing, the project compiles. In a LuaLaTeX project a change then usually shows within a second or two: only the pages it touched are typeset again (the status says **Preview**), and the whole compile follows and replaces them. Errors and warnings are listed under **Log** with file and line; click one to jump to it. Errors always show. Warnings are folded into one line per package (for example `tagpdf · 38`), and repeats that differ only in a line number appear once with a count; open a group, or **Expand all**, to read them. The compile status shows which engine ran (for example `lualatex-dev`).

**Download** gives you the PDF, Word (converted from LaTeX), the LaTeX source as a `.zip`, or the imported original.

## Figures

A figure is a folder `figures/<name>/` with two files: `data.json`, the data and how it looks, and `plot.py`, the Python (matplotlib) that draws it. InkTrace runs `plot.py` and puts the result in `figures/<name>/<name>.pdf`. Because both are ordinary files, people edit them together, the agent can propose changes to them, and history, review and GitHub see every change.

**Make one** with the chart button above the file list. Pick a name and a kind (line, scatter, bar, stacked bar, area), and paste your data from Excel or as CSV, first row the column names; leave it empty to start from sample data.

**Edit it.** Opening `data.json` opens the figure editor. The preview is `plot.py`'s own output, rebuilt a moment after each change, so it is exactly what the paper gets.

- On the picture: double-click the title, an axis name or a legend entry to retype it (LaTeX math like `$\alpha$` works); hover the empty spot to add one. Drag the legend to move it. Drag a data point to change its value; for a scatter plot, both values. Hover a point to read it.
- **Data:** a table that works like a spreadsheet. Enter moves down and adds a row at the end; paste a block from Excel into any cell; rename a column in its header (series follow); **Paste table…** or **Import CSV…** replaces the data. Dots in the header show which columns are drawn.
- **Style:** the kind, title, both axes (column, name, linear or log, range), size (one column, two columns, square, or inches), font (serif like the text, or sans) and size, a color palette (colorblind-friendly, Tableau, grey), legend and grid.
- **Series:** each line or bar set: its column, name, color, marker, line style, error bars from another column, hide, reorder, remove.
- ⌘/Ctrl-Z undoes your own figure changes. **plot.py** and **data.json** open the files as code; the **Chart / Code** switch above the editor goes back.

**Put it in the text** with **Insert into text**: a `figure` environment with `\includegraphics`, after the paragraph you were last in, and `\usepackage{graphicx}` if the project lacks it. Write the `\caption`.

**Anything the editor doesn't do**, do in `plot.py`: it is yours to change, and InkTrace runs it as it is. It must read `data.json` and save `<name>.pdf` next to itself; the editor keeps working for what it reads. Before every compile, figures whose files changed are rebuilt. If one fails, the log says which and why, with **Hand to agent**.

**Ask the agent** for a figure: "plot accuracy per epoch, ours 62.1, 70.3, 75.8, baseline 58.4, 64.0, 67.9". It writes both files, InkTrace builds its version before using it, and if the build fails the agent gets the error and fixes it. It uses only numbers you gave it or that are in the project. New files are created directly; changes to existing text, like the `\includegraphics`, follow the review mode.

## Working with the agent

The agent lives in the chat under the editor. Each person has their own conversation with it: co-authors don't see yours, and you don't see theirs. What the agent changes is in the paper for everyone, marked with whose request it was and what it asked for. While it works on a co-author's request, the bar above the chat says whose it is, and anyone who can edit can stop it. Shift + Enter sends, Enter starts a new line. The microphone button types what you say (Chrome, Edge and Safari; the browser sends the sound to its own speech service, Chrome to Google; in the desktop app on a Mac from 0.1.5, where macOS asks once for the microphone and speech recognition).

Tell it what you want in your own words, in any interface language:

- `Shorten the abstract to 150 words`, `把第二节写得更正式一些`
- **Select a passage** in the source first, and the agent changes only that passage (the chip above the input says so; click ✕ to lift the limit).
- In the **Log**, **Hand to agent** next to an error or a warning group asks it to fix that. If it can't be fixed in the source (a package missing on the server, a harmless warning), the agent says so instead.
- Find and replace still works without a model: `method → framework`, `Replace “method” with “framework”`. Commands, comments and arguments like `\label{…}` and `\cite{…}` are never touched.

**Which model.** The agent uses your own model, set up in **My connections** (avatar menu):

- **The agent on your computer.** Install Node 22 and sign in to Claude Code (or Codex, or run Ollama) on your own machine, clone InkTrace and run `npm install`. In **My connections**, **Create connection token**, then run the command shown there (`npm run agent -- --server … --token …`). While it runs, requests you send to "my computer" go to that machine, use its models, and come back as edits. The token reaches only your own tasks; making a new one replaces it.
- **Your API key**: Anthropic, OpenAI, OpenRouter, or any OpenAI-compatible service. The key is checked by listing its models, kept encrypted on the server, used only for your requests, and never shown again.
- **The server's models**, if your server offers them (a signed-in Claude Code, Codex, Ollama).

With Ollama, pick the largest model your machine runs: the model list shows each one's size. In our tests a 3B model answered with summaries instead of edits.

The chip above the input shows the model and where the text goes (**text goes to Anthropic**, **to OpenAI**, **from your computer**, **stays on the server**). Click it to switch: models are grouped as **My computer**, **My keys** and **Server**, by exact version (for Claude Code: Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 and earlier), with the reasoning efforts each has. Models you can't use are greyed out with the reason. Your pick applies to your own requests; with none, your computer is used if it is connected, then your first key, then the project or server default. The agent can't run commands or touch your files itself: it reads what InkTrace gives it, asks InkTrace to compile, read or search, and answers with exact edits.

**Two modes**, switched above the input:

- **Review** (the default). Nothing is written until a person says so. Each edit is split into pieces, word by word (Chinese and Japanese too), shown struck through and in green in the source, marked yellow on the PDF, and listed in the **Review** panel. For each piece:
  - **✓ Accept** writes it. It is still the agent's text, recorded under the person who assigned the agent, and also marked as accepted by you.
  - **✕ Reject** drops it.
  - **✎ Reject with comment**: write what is wrong. The agent proposes that piece again, following your comment, and the new proposal appears in the same place.
  - A whole edit or task can be accepted or rejected at once. In the panel, `J`/`K` move between pieces, `A` accepts, `R` rejects, `C` comments.
  - **On the PDF**: click a yellow mark. A card opens under it with the change in plain words (old text struck out, new text after it) and the same choices; after each one it moves to the next piece, so you can review the paper by reading it. `J`/`K`, `A`, `R`, `C` work there too, `Esc` closes it.
  - If someone changes the original text before you decide, the piece is marked **the original text has changed** and can't be accepted; reject it, with a comment if you want the agent to try again.
  - **Proposals** in the PDF bar (LuaLaTeX projects) shows the PDF as it would look with every pending piece accepted, typeset in a second or so; nothing is written. Turn it off to see the document as it is. It ends by itself once every piece is decided.
- **Edit directly**. The agent writes each edit into the source as it goes.

In both modes:

- **Stop** halts the task at once; the server refuses anything the agent tries afterwards, and proposals not yet reviewed are discarded.
- **Revert** takes back the whole task, or one change from the task card. Only the agent's characters are removed, and the text it replaced comes back. If a co-author typed inside the agent's text in the meantime, their words stay and you are asked to check by hand.

**It remembers.** Each request comes with your conversation with it in this paper so far: your earlier requests, the agent's replies, and what was accepted or rejected, with people's comments. So "the same in section 3" or "not like last time" work, and it does not propose again what you rejected. Preferences you state for all your writing ("never use em dashes", "keep claims cautious"), in a request or in a rejection comment, are kept for all your papers: see, add or delete them in the model menu, **What the agent remembers…**

**Decide by typing.** Say "accept all the dash changes" or "reject the ones in the abstract, too casual". The agent picks them out and shows a card in the chat: which ones, **Go ahead** or **Cancel**. Tick **From now on, go ahead without asking** to skip the card. A reason you give is kept as each piece's comment; the agent does not redo those pieces unless you ask.

**Longer jobs, typesetting included.** For work that needs more than one look ("fit it in 10 pages", "fix the overfull lines", "put Figure 3 at the top of page 5"), the agent works in steps: it compiles its draft on a copy of the project (your text does not change), sees the page count, errors, overfull lines and what is on each page, reads and searches the files, and adjusts, up to 8 steps. The banner shows each step; **Stop** ends it. Only the finished draft is proposed, and the task card lists the steps it took.

**Speak up while it works.** While the agent works on your request, what you send goes to that task; it reads it at its next step. If it finished before reading it, it takes it up as a new request. If its worker stops (a server restart, your computer going to sleep), the task carries on from its last step.

**My agent, for all your papers.** Next to your project list, **My agent** is one conversation across all your papers. Ask about them ("which papers still have proposals to review?", "what does my co-author's survey say in its introduction?"), or have it change several at once ("add grant 62306123 to the acknowledgements of all my papers", "bring the method changes from the CHI paper into the TOCHI version"). It reads your papers (only the ones you can open) and hands each change to that paper's agent. The request appears in your chat in that paper, marked **From my agent**, and the changes wait there as proposals for you to review. It never changes a paper you can only view. At the top, it shows what happened since you were last here: proposals waiting, finished tasks, what co-authors did, and what it learned.

With the agent on your own computer, all of this needs the desktop app 0.1.6 or newer.

The agent can't sign or seal, and it is told never to touch signatures. If you ask it to, it says so.

## Who wrote what

Turn on **Authors** above the editor to color the source by author. On the PDF, **Attribution** colors the text the same way. Hover a passage to see who wrote it, or which agent task and who assigned it; click to jump to the source.

The **Attribution** tab shows each person's share of the text and a paragraph view you can filter by author. **History** lists every session: imports, edits, each agent operation, reverts.

Every change by the agent is recorded under the person who asked for it. Tasks, the PDF and the history all show it as "*Name* assigned agent".

## Signing and sealing

Contracts and bids have blanks after labels such as "Signature:", "Seal:", "Date:", "签字：", "盖章：" or "署名：". InkTrace finds these in all the interface languages, highlights them on the PDF and lists them under **Signing**.

1. Enroll your face once, from the avatar menu. You agree to how the photo is used, then take one clear photo.
2. Click a highlighted blank, or **Sign** in the list. Draw, type or upload your signature; for a seal, upload the seal image.
3. Look at the camera. The new photo is compared with your enrolled one, and the signature goes in only if they match.

Under the signature, InkTrace prints your name, the time to the second, and the evidence record number. If a date blank follows, it fills in today's date in the document's language and the server's time zone.

To undo a signature, you also need a face check; only the signer or a project owner can do it. Undoing puts the blank back and the date too, and the undo is recorded as well.

The **Signing log** shows each event with person, time, face-match score and document fingerprint. The records are chained by hash, and the panel shows whether the chain is intact. You can download it as JSON. Only the signer and the project owner can see the check photos.

> This is a record of who signed and when. It is not a certificate-based legal e-signature, and there is no liveness check yet.

## Sharing

**Share** (in the workspace, or **⋯ → Share** in the list) has three parts:

- **Invite link.** Pick a role and click **Create link**. Anyone who opens the link and logs in (or registers) joins with that role. Links last 14 days and can be revoked; a link never lowers a role someone already has.
- **Add a registered person** by username or email.
- **Members:** owners can change roles or remove people. Removing or downgrading someone closes their open editor at once.

| Role | Can |
| --- | --- |
| Owner | everything, including members, sharing and deleting |
| Editor | edit the source and give the agent tasks |
| Signer | read, and sign or seal where asked |
| Viewer | read and download |

**Delete** moves a project to the **Trash** and closes it for every member. Signing records are kept. Owners restore projects from **Trash**. Members who aren't owners can **Leave project** instead.

## GitHub

A project can follow a GitHub repository: one branch, and optionally one folder of it. Everyone who may edit the project can sync, like collaborators on the repository.

1. **Connect your GitHub account** in **My connections**: **Connect GitHub** takes you to GitHub to approve InkTrace and back again (if your server is set up for it). Otherwise sign in with a code, or paste a token: a fine-grained token needs the repositories you sync with **Contents: read and write**; a classic token needs `repo`. It is kept encrypted and used only for syncing.
2. **Link the project**: **GitHub** in the top bar (owners), then pick the repository from the list of yours (type to search; pasting `owner/name` or its address also works), a branch (the default branch if empty) and a folder (the whole repository if empty). You need write access to it. If the repository already has files, they are pulled in first.
3. **Pull** brings GitHub's new commits in. Files changed only on GitHub are taken as they are; files changed on both sides are merged line by line. Where both changed the same lines, InkTrace keeps its own lines and lists the file as a conflict. **Compare** shows each place where the two differ, this copy next to GitHub's with the changed words marked; take GitHub's lines one place at a time (**Use GitHub's here**), or the whole file (**Use GitHub's**). **Keep this side** settles the file as it is now.
4. **Push** sends what changed here as one commit, with your message. The commit lists who wrote in InkTrace since the last push and the agent tasks. If GitHub has new commits, pull first; push waits until conflicts are settled.

The GitHub button shows a dot when there is something to pull or push, orange for conflicts. Members without a GitHub account of their own sync with the account of the person who linked the project; the commit says who pushed. Pulls appear in **History**, and text pulled from GitHub is marked "from GitHub" in the author colors.

To start from a repository instead, use **New project → Import from GitHub…** (also on the empty project list): pick one of your repositories and it becomes a project that stays linked, ready to pull and push.

## Languages

The interface comes in 17 languages: Simplified and Traditional Chinese, English, Japanese, Korean, Spanish, French, German, Italian, Brazilian Portuguese, Russian, Arabic (right to left), Hindi, Indonesian, Vietnamese, Thai and Turkish. Server messages, agent replies and errors follow your choice too.

Documents can be in any of these scripts:

| Document | Set up as |
| --- | --- |
| Chinese | `ctexart`, XeLaTeX |
| Japanese | `ltjsarticle` (LuaTeX-ja), LuaLaTeX |
| Korean | `kotex`, LuaLaTeX |
| Everything else | `babel` with the language's own rules, LuaLaTeX, a font that has the script. Arabic and Hebrew run right to left; Hindi, Thai and Hebrew text can mix with Latin |

Translations were drafted by machine and checked automatically for completeness and placeholders. Native speakers are very welcome to improve them: see [Translating](translating.md).
