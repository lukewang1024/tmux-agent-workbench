# Local Workbench state

The local Core and Node gateway share `$XDG_STATE_HOME/tmux-agent-workbench/sqlite-v1/state.sqlite`.
Use Node 24 with the built-in SQLite module, Python 3.10+ with SQLite JSON
support for import/export, and a local filesystem with working WAL locks.
Use the same state root for the CLI, daemon and gateway. Each remote host
owns its state. Do not place a live WAL database on a network share.

## Cutover

1. Back up the state directory, service definitions, binaries and links.
   Verify the source is a peer-v2 board. Stop all writers, including the Web
   gateway and any older Core processes that can write state.
2. Use the new Core and Web from the same build. With a private umask, run
   `python3 bin/workbench-state-db.py "$root"` where root is the
   tmux-agent-workbench state directory. The default gateway directories
   are web and web-preview. For custom immediate subdirectories pass all
   names with `--web`. See the importer's PATTERNS, TEXT and WEB for the
   exact inventory.
3. Import checks integrity and compares every reconstructed record to its
   source before publishing the directory. Start the services and verify
   pane inventory, tasks, pins, organization, confirmations and live refresh.
   Check the server checkpoint revision advances during activity. Old files
   remain a historical snapshot. Editing them cannot update the database.

The board header and cards share one transaction. The document revision
invalidates Web list caches, while task revisions still guard concurrent edits.
Other records use their original state-relative names. The directory activates
the database. Preserve it together with WAL files. An unreadable active
database must be repaired before resuming writes.

## Backup and rollback

Run `python3 bin/workbench-state-db.py "$root" --export "$new_directory"`
to produce a consistent snapshot in a fresh private directory. Never copy
only the main database file while writers are running. For rollback, quiesce
writers before a final export. Restore the previous peer-v2 build against a
clean state tree populated from that export, retaining unrelated files and
excluding superseded records. Reconcile deleted keys against the old inventory.
Keep the SQLite directory safe outside the active tree until verification.

Credential and access records, provider-managed transcripts, external protocol
files, logs, locks, temporary caches, worktrees and browser-local settings are
outside the import. Back up those separately as applicable.

## Private gateway storage

Use a separate private directory for each gateway. Stop the gateway and all
CLI writers for that directory. Back up its private records independently
of ordinary workspace backups. Run
`python3 bin/workbench-state-db.py "$web_directory" --security` as the
gateway user with umask 077. Verify the source and target counts and keep
the original records in a private offline backup outside the live tree.
Start only a compatible gateway and CLI. Repeat for standby instances.

The security-v1 directory contains security.sqlite. It has its own application
ID and WAL. The .security-required marker rejects fallback if the directory
is missing. Passkeys and grants, browser sessions, invitations, paired nodes,
connection receipts, connector configuration and Web Push records use the
security database. External policy configuration, TLS files and audit logs
keep their existing interfaces. File permissions do not isolate processes
running as the same OS user. This migration does not encrypt the volume.

For a downgrade, stop all writers and export the current private records with
`python3 bin/workbench-state-db.py "$web_directory" --security --export "$new_private_directory"`.
Check that the fresh directory contains only current records before starting
the previous build with that state. Never merge old credential snapshots
over a newer export. This could restore revoked grants or used invitations.
Use SQLite's online backup API for a database copy. Do not bundle the
security export, database or WAL with normal support archives.
