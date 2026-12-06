# session-archive

Pi parses a session's whole JSONL file on resume and keeps every entry in
memory, although after a compaction the model context only reaches back to the
compaction's first kept entry. Long sessions grow to hundreds of MiB (one here:
549 MiB, 58k entries, 3.2 s and about 0.73 GiB of heap to load), almost all of
it before the latest compaction.

This extension moves that part out of the live file on every compaction,
losslessly.

## What happens on `session_compact`

1. Entries before the compaction's first kept entry, and entries on older
   branches that start there, are written byte for byte to a zstd chunk:

   ```text
   <session>.archive/
   ├── index.json          # one generation per archived compaction
   ├── 0001.jsonl.zst      # original lines; 64 MiB frames, each verified
   └── 0002.jsonl.zst
   ```

2. The live file is rebuilt as: the header, copies of the state entries pi and
   extensions read from the branch, then the first kept entry and everything
   that descends from it. The carried state is the `custom` and
   `custom_message` entries on the branch, the latest `model_change`,
   `thinking_level_change` and `session_info`, and the first user message
   (the `/resume` label). These copies are chained in front of the first kept
   entry, so the model context does not change.
3. The new file is loaded with pi's own `SessionManager` and must produce the
   same context entries, leaf, session name, model and thinking level. Only
   then is the index written and the live file replaced (temp file and
   rename, retried while Windows reports the file in use). On any failure the
   chunk and index change are rolled back and the live file is untouched.

All of this runs synchronously inside the hook, so no session write can land
between reading and replacing the file.

## Reading archived history

- `session_archive_search` (tool): regex or literal search over the archive,
  returning entry IDs and snippets.
- `/session-archive`: show the generations; `/session-archive search <text>`;
  `/session-archive restore` merges everything back into the live file and
  reloads the session. Restore keeps the chunks and retires the index as
  `index.restored-<time>.json`.
- Navigating `/tree` into an entry archived by the running process restores
  the file automatically, since pi still holds that history in memory and
  would otherwise append children to entries the file no longer contains.
- Outside pi: `zstd -dc <session>.archive/0001.jsonl.zst` or `rg -z`.

## Guards

Archiving is skipped, with one warning per reason, and the file is never
rewritten when:

- the header is not a version 3 session (the format pi 1.8 writes), or the
  compaction entry lacks `id` or a string `firstKeptEntryId`;
- any entry has a type this extension does not know;
- the compaction is not on the current branch;
- the file's entries do not match the loaded session in order (for example,
  a second pi process appended to it), or the file changes while archiving.

So a `pi update` that changes the session format turns archiving off rather
than corrupting a session. `pi update` replaces only
`~/.pi/agent/install/releases/<version>` and `current-version`; it does not
touch `~/.pi/agent/extensions` or the links `install.ps1`/`install.sh` create.

## Known limits

- The running process keeps its in-memory history until the session is
  resumed; the memory saving starts on the next load.
- Footer usage totals after a resume count only entries still in the file.
- Compactions committed from boundary drafts (`turn_end` or
  `agent_before_settle` returning a `compaction` draft) do not emit
  `session_compact` (upstream #12263), so they are not archived until the
  next ordinary compaction.
- Two pi processes writing the same session file are detected only when the
  file differs from memory at archive time.
