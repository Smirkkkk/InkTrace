# User guide

This guide walks through InkTrace the way you would use it: start a project, write, bring in the agent, check who wrote what, sign, and share. Button names are as they appear in the English interface.

## Your account

Register with your **real name**: it appears on everything you write and sign. You log in with your username or email. After five wrong passwords in a row, the account is locked for 15 minutes.

The avatar menu (top right) holds **Enroll your face** (needed before you can sign), the **language** picker, **Change password** and **Sign out**. The language follows your browser until you pick one.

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

Edits save as you type, and everyone sees everyone's cursor. Two seconds after you stop typing, the project compiles. Errors and warnings are listed under **Log** with file and line; click one to jump to it. The compile status shows which engine ran (for example `lualatex-dev`).

**Download** gives you the PDF, Word (converted from LaTeX), the LaTeX source as a `.zip`, or the imported original.

## Working with the agent

The agent lives in the chat under the editor. The whole project shares one conversation, so everyone sees what was asked and by whom.

Today the agent does **find and replace across the project**. Type what you want in any interface language, for example:

- `method → framework`
- `Replace “method” with “framework”`
- `把“方法”替换为“分析框架”`, `「手法」を「枠組み」に置き換えて`, `Ersetze „Methode“ durch „Rahmen“`

The agent changes one occurrence at a time, and you can watch it in the source and the PDF. It skips a paragraph while someone is typing in it and comes back later. It never touches LaTeX commands, comments, or arguments such as `\label{…}`, `\cite{…}` and `\input{…}`.

- **Stop** halts the task at once. Changes made so far stay. Anything the agent tries after that, the server refuses.
- **Revert** takes back the whole task, or one change from the task card. Only the agent's characters are removed, and the text it replaced comes back. If a co-author typed inside the agent's text in the meantime, their words stay and you are asked to check by hand.

The agent can't sign or seal. If you ask it to, it says so.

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
