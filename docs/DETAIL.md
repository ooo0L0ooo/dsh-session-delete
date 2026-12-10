# Delete session

Adds a permanent **Delete session** action to the Workspace session menu in the
sidebar. Archiving only hides a session and can be undone; this plugin removes
the session record itself.

## Using it

1. In the sidebar, point at a session under a Workspace (or in the single list)
   and open its `…` menu.
2. Choose **Delete session** at the bottom of the menu.
3. Confirm in the dialog. The row disappears immediately and cannot be restored.

## What the deletion does

- Archives the session first, which stops whatever it still runs (a running
  turn, subagent children, background jobs, scheduled reminders).
- Waits for those stops to settle and flushes the session's pending writes, so
  no buffered event can land after the files are gone.
- Detaches it from every Workspace account, so it leaves the grouped and single
  list views.
- Removes the session's durable log directory from the profile.
- Keeps the archive entry as a tombstone, so a late wake cannot recreate a
  header-less log, and announces the removal to open clients.

## Limitations

- A session that is still loaded in the app is deleted after its running work
  is stopped. If that work refuses to settle within six seconds, the deletion
  fails and nothing is removed.
- Subagent child sessions are refused; they belong to their parent's subagent
  tree.
- Session titles, web-search caches, memory notes and other plugin-owned data
  that merely *reference* a session are not touched.
- Deletion is permanent. There is no trash and no undo.
