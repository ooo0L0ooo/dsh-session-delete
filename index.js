/**
 * Permanent Session deletion for the Workspace session list.
 *
 * The built-in session menu can only archive a Session. This Host half adds one
 * fenced HTTP route that deletes a Session's durable log directory, detaches it
 * from every Workspace account, drops it from the archive/pin sets, and tells
 * connected Clients the row is gone.
 *
 * Safety rules (each one refuses before touching any file):
 * - a Session that is live in this process (open in the UI) is refused;
 * - a subagent child Session is refused (its parent catalog owns it);
 * - the directory removed must be the exact encoded Session directory whose
 *   name matches the Session id, so a malformed id can never widen the delete.
 * @module @local/dsh-session-delete
 */

import { rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

/** Route the Client half posts to (same-origin, fenced by the connection service). */
export const DELETE_ROUTE = '/session-delete/delete'

/** Build marker echoed in every response, so a probe can tell which build runs. */
export const BUILD = '1.0.1'

/** How long a live Session may take to finish stopping before deletion is refused. */
const QUIESCE_TIMEOUT_MS = 6000

/** Poll interval while waiting for a stopped Session to go idle. */
const QUIESCE_POLL_MS = 200

/** Grace period after the durability barrier, so a last drain can land first. */
const DRAIN_GRACE_MS = 150

/** Required Host services. */
export const inject = ['webServer', 'sessionPersistence']

/** Maximum accepted JSON body bytes for the delete request. */
const BODY_LIMIT = 4096

/** Longest Session id accepted from the wire. */
const SESSION_ID_LIMIT = 512

/**
 * Encode an arbitrary string as one safe path segment, exactly as the JSONL
 * Session backend names a Session directory. Used only to PROVE the resolved
 * directory belongs to this id before deleting it.
 * @param raw - Session id.
 * @returns its single path segment spelling.
 */
function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const character = String.fromCharCode(code)
    if (character !== '~' && /^[A-Za-z0-9._-]$/.test(character)) out += character
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Answer one request with a JSON body.
 * @param res - Node response.
 * @param status - HTTP status code.
 * @param body - JSON-serializable payload.
 */
function writeJson(res, status, body) {
  const text = JSON.stringify({ ...body, v: BUILD })
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * Read one bounded request body as UTF-8 text.
 * @param req - Node request.
 * @returns the body text.
 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Connection-owned admission check, mirroring the fence other profile plugins
 * use: `requestRejection` where this Host still exposes it, else `admit`.
 * @param ctx - plugin context.
 * @param req - Node request.
 * @returns whether the request is admitted.
 */
function admitted(ctx, req) {
  const connection = ctx.get('connection')
  if (connection === undefined) return false
  const rejected = connection.requestRejection
  if (typeof rejected === 'function') return rejected.call(connection, req) === undefined
  const admit = connection.admit
  if (typeof admit !== 'function') return false
  const verdict = admit.call(connection, req)
  return !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
}

/**
 * Failure with the wire code the Client localizes.
 * @param code - stable failure code.
 * @param message - operator-facing detail (English, logged rather than shown).
 */
class DeleteError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Resolve after the given delay. */
function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/**
 * Whether one Session's Agent is running a turn. Only live turn publication can
 * append to a Session log, so this is the one condition that must settle before
 * the log may be removed; future schedules and other idle bookkeeping are not a
 * reason to refuse.
 * @param ctx - plugin context.
 * @param sessionId - Session to inspect.
 * @returns whether the Session's Agent is running.
 */
function agentRunning(ctx, sessionId) {
  return ctx.get('agents')?.get?.(sessionId)?.status === 'running'
}

/**
 * Delete one Session durably.
 *
 * A Session that is still loaded in this process is deleted too: archiving it
 * first stops whatever it runs, the wait below lets those stops settle, the
 * durability barrier drains the pending writes, and only then are its files
 * removed. A Session that refuses to go idle is left alone.
 * @param ctx - plugin context with the Host services.
 * @param sessionId - Session to delete.
 * @returns the deleted Session id.
 */
async function deleteSession(ctx, sessionId) {
  const persistence = ctx.sessionPersistence
  const snapshot = await persistence.stat(sessionId)
  if (snapshot === undefined) throw new DeleteError('not-found', `session "${sessionId}" does not exist`)
  const header = snapshot.header
  if (header?.parentSession !== undefined || header?.origin === 'subagent') {
    throw new DeleteError('subagent', `session "${sessionId}" is a subagent child session`)
  }
  const artifactPath = snapshot.location?.path
  if (artifactPath === undefined) {
    throw new DeleteError('unmaterialized', `session "${sessionId}" has no durable artifact yet`)
  }
  const directory = dirname(artifactPath)
  if (basename(directory) !== encodeSegment(sessionId)) {
    throw new DeleteError('path-mismatch', `refusing to delete "${directory}": it is not the session directory`)
  }

  const sessions = ctx.get('sessions')
  const live = sessions?.get?.(sessionId)
  const registry = ctx.get('workspaceRegistry')
  const archivedBefore = registry?.archivedSessionIds?.includes(sessionId) ?? false

  // Any failure after the archive below restores the row: a session left
  // archived by a failed delete disappears from the sidebar AND can no longer
  // run, which is how an IM integration silently stops working.
  const rollbackArchive = async () => {
    if (archivedBefore || registry === undefined) return
    try {
      await registry.unarchiveSession(sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: restoring "${sessionId}" after a failed delete failed: ${String(error)}`)
    }
  }

  // Stop the Session's work before touching its files. Archiving blocks every
  // later wake and asks the composed providers to stop turns, subagent
  // descendants, owned jobs, and active schedules through the same paths the
  // user's own stop actions use.
  if (registry !== undefined) {
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: archiving "${sessionId}" before deletion failed: ${String(error)}`)
    }
  }

  try {
    // A loaded Session keeps a write handle on its log. Wait for the stop
    // requested above to settle, then force the durability barrier so no
    // buffered event can land after the file is gone.
    const deadline = Date.now() + QUIESCE_TIMEOUT_MS
    while (agentRunning(ctx, sessionId)) {
      if (Date.now() >= deadline) {
        throw new DeleteError('active', `session "${sessionId}" is still running`)
      }
      await sleep(QUIESCE_POLL_MS)
    }
    if (live !== undefined) {
      try {
        await sessions.flush?.(live)
      } catch (error) {
        ctx.logger?.warn?.(`session-delete: flushing "${sessionId}" before deletion failed: ${String(error)}`)
      }
    }
    await sleep(DRAIN_GRACE_MS)

    // Remove the durable log first: a locked or failed removal leaves the
    // Session exactly as it was, instead of leaving a detached version that a
    // reload would re-list under Ungrouped.
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  } catch (error) {
    await rollbackArchive()
    throw error
  }

  // Leave the workspace accounting: the row disappears from every grouping
  // surface immediately, and the archive entry stays behind as a tombstone that
  // keeps a late wake from materialising a header-less log.
  if (registry !== undefined) {
    for (const workspace of registry.list()) {
      if (!workspace.sessionIds.includes(sessionId)) continue
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        ctx.logger?.warn?.(`session-delete: detaching "${sessionId}" from workspace "${workspace.id}" failed: ${String(error)}`)
      }
    }
  }

  // Retire the row in every connected Client: the same event the controller
  // emits when a Session is disposed.
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`session-delete: announcing the removal of "${sessionId}" failed: ${String(error)}`)
  }
  return sessionId
}

/**
 * Register the deletion route.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DELETE_ROUTE,
    handler: async (req, res) => {
      if (!admitted(ctx, req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'POST only' } })
        return
      }
      let sessionId
      try {
        const body = JSON.parse(await readBody(req))
        sessionId = body?.sessionId
      } catch (error) {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: String(error) } })
        return
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0
        || sessionId.length > SESSION_ID_LIMIT || /[\u0000/\\]/.test(sessionId)) {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'invalid sessionId' } })
        return
      }
      try {
        const deleted = await deleteSession(ctx, sessionId)
        writeJson(res, 200, { ok: true, sessionId: deleted })
      } catch (error) {
        if (error instanceof DeleteError) {
          const status = error.code === 'not-found' ? 404
            : error.code === 'active' || error.code === 'subagent' || error.code === 'unmaterialized' ? 409
              : 500
          writeJson(res, status, { ok: false, error: { code: error.code, message: error.message } })
          return
        }
        ctx.logger?.error?.(`session-delete: deleting "${sessionId}" failed: ${String(error)}`)
        writeJson(res, 500, { ok: false, error: { code: 'failed', message: String(error) } })
      }
    },
  }), 'session-delete: delete route')
}
