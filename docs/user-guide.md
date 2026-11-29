# User guide

This guide walks through InkTrace the way you would use it: start a project, write, bring in the agent, check who wrote what, sign, and share. Button names are as they appear in the English interface.

## Your account

Register with your **real name**: it appears on everything you write and sign. You log in with your username or email. After five wrong passwords in a row, the account is locked for 15 minutes.

The avatar menu (top right) holds **Enroll your face** (needed before you can sign), the **language** picker, **Change password** and **Sign out**. The language follows your browser until you pick one.

**As a desktop app.** In Chrome or Edge, choose **Install as a desktop app** in the avatar menu (or the install icon in the address bar). InkTrace then opens in its own window, with its own icon in the Dock or Start menu, on macOS, Windows and Linux. In Safari, choose **File → Add to Dock**. It is the same app on the same server, so there is nothing else to download or update.

## Projects

**New project** offers:

| Choice | What you get |
| --- | --- |
| Sample project | A short paper split over several files, for trying the agent |
| Upload… | A Word file (`.docx`, converted to LaTeX), a LaTeX project (`.zip`) or a single `.tex` |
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

Edits save as you type, and everyone sees everyone's cursor. Two seconds after you stop typing, the project compiles. Errors and warnings are listed under **Log** with file and line; click one to jump to it. Errors always show. Warnings are folded into one line per package (for example `tagpdf · 38`), and repeats that differ only in a line number appear once with a count; open a group, or **Expand all**, to read them. The compile status shows which engine ran (for example `lualatex-dev`).

**Download** gives you the PDF, Word (converted from LaTeX), the LaTeX source as a `.zip`, or the imported original.

## Working with the agent

The agent lives in the chat under the editor. The whole project shares one conversation, so everyone sees what was asked and by whom.

Tell it what you want in your own words, in any interface language:

- `Shorten the abstract to 150 words`, `把第二节写得更正式一些`
- **Select a passage** in the source first, and the agent changes only that passage (the chip above the input says so; click ✕ to lift the limit).
- In the **Log**, **Hand to agent** next to an error or a warning group asks it to fix that. If it can't be fixed in the source (a package missing on the server, a harmless warning), the agent says so instead.
- Find and replace still works without a model: `method → framework`, `Replace “method” with “framework”`. Commands, comments and arguments like `\label{…}` and `\cite{…}` are never touched.

**Which model.** The chip above the input shows the model and where the text goes: **text goes to Anthropic** for Claude Code, **to OpenAI** for Codex, **stays on the server** for a local model. Click it to switch: every model the server has is listed by its exact version (for Claude Code: Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 and the previous ones; for Codex: the models in its own catalog), with the reasoning efforts that model has. Models your account can't use are greyed out with the reason, and the default shows which model it really is. Your pick applies to your own requests and is remembered in your browser; the project owner can also **make it the project default** for everyone who hasn't picked. The agent gets no tools: it sees the files sent to it and answers with exact edits.

**Two modes**, switched above the input:

- **Review** (the default). Nothing is written until a person says so. Each edit is split into pieces, word by word (Chinese and Japanese too), shown struck through and in green in the source, marked yellow on the PDF, and listed in the **Review** panel. For each piece:
  - **✓ Accept** writes it. It is still the agent's text, recorded under the person who assigned the agent, and also marked as accepted by you.
  - **✕ Reject** drops it.
  - **✎ Reject with comment**: write what is wrong. The agent proposes that piece again, following your comment, and the new proposal appears in the same place.
  - A whole edit or task can be accepted or rejected at once. In the panel, `J`/`K` move between pieces, `A` accepts, `R` rejects, `C` comments.
  - If someone changes the original text before you decide, the piece is marked **the original text has changed** and can't be accepted; reject it, with a comment if you want the agent to try again.
- **Edit directly**. The agent writes each edit into the source as it goes.

In both modes:

- **Stop** halts the task at once; the server refuses anything the agent tries afterwards, and proposals not yet reviewed are discarded.
- **Revert** takes back the whole task, or one change from the task card. Only the agent's characters are removed, and the text it replaced comes back. If a co-author typed inside the agent's text in the meantime, their words stay and you are asked to check by hand.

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
