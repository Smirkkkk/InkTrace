# Translating

Every piece of interface text, in the browser and from the server, comes from one catalog per language in [`packages/i18n/locales`](../packages/i18n/locales). The catalogs were drafted by machine and checked by script. If you speak one of the languages, corrections are very welcome.

## How it works

Messages are written in Simplified Chinese in the code, and that text is the key:

```ts
tr('删除 {0}？', fileName)                  // browser
throw new HttpError(403, L('角色不对'))      // server
```

A catalog maps each key to its translation:

```json
{ "删除 {0}？": "Delete {0}?" }
```

- `{0}`, `{1}` … are filled in at run time. Keep each one exactly once; you may move them around.
- A missing translation falls back to English, then to the Chinese source.
- The server renders messages per reader, from `?lang=`, the `x-inktrace-lang` header or `Accept-Language`. Error responses also carry the key as `code`, which stays the same in every language.
- Arabic sets `dir="rtl"` on the page.

## Improve a translation

1. Open `packages/i18n/locales/<code>.json` and change the value; never change the key.
2. To see where a message appears, run

   ```bash
   node packages/i18n/scripts/extract.mjs --refs /tmp/refs.json
   ```

   and look the key up in `/tmp/refs.json` (file and line).
3. Run the check, which also runs as part of `npm test`:

   ```bash
   node packages/i18n/scripts/extract.mjs --check
   ```

Some messages are pieces of a sentence: a word inserted into another message, or a fragment starting with a comma. The source line tells you how they join.

## Add a language

1. Add it to `LANGS` in `packages/i18n/src/index.ts`: code, native name, and `rtl: true` if it runs right to left.
2. Copy `en.json` to `<code>.json` and translate the values.
3. If documents in that language need special LaTeX setup, add it to `BABEL` in `services/server/src/texlang.ts`: the babel name, and a font if Latin Modern lacks the script.
4. If people will write signature labels or chat commands in it, add the words to `packages/document-core/src/signatures.ts` (labels) and `services/server/src/intent.ts` (stop, revert, replace).
5. Run `npm test`.

## When you change code

Write new interface text with `tr('…')` or `L('…')`, then run

```bash
node packages/i18n/scripts/extract.mjs --lint
```

It regenerates `zh-CN.json`, lists Chinese text that isn't wrapped yet, and `--check` lists every language that is missing the new message.
