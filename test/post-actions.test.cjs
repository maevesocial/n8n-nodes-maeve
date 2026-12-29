const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const { test } = require('node:test')
const { NodeApiError, NodeHelpers } = require('n8n-workflow')
const actions = require('./fixtures/actions.json')
const f = require('./fixtures/post-actions.json')
const { Maeve } = require('../dist/nodes/Maeve/Maeve.node.js')

const { workspaceId, post } = f
const [linkedin, instagram, second, expired] = f.accounts
const draft = actions.writes.find(({ action }) => action === 'create_draft').input
const refused = (status, code, details) => {
  const error = new Error(`Raw server text ${status}`)
  error.response = { status, data: { data: null, error: { code, message: 'Raw server text', details } } }
  return error
}
const lost = () =>
  new NodeApiError(
    { name: 'Maeve Social', type: 'maeve', typeVersion: 2, position: [0, 0], parameters: {} },
    {
      message: 'Fixture connection closed at https://uploads.example.test/autumn?signature=synthetic-secret',
      code: 'ECONNRESET'
    },
    { httpCode: 'ECONNRESET' }
  )

/** Runs a version 2 step. `respond` answers Maeve's API and `put` the signed upload. */
function step(params, respond, { continueOnFail = false, upstream = {}, binary, typeVersion = 2, put = () => ({}) } = {}) {
  const calls = []
  const puts = []
  const helpers = {
    async httpRequestWithAuthentication(credential, options) {
      assert.equal(credential, 'maeveApi')
      const call = { ...options, path: new URL(options.url).pathname }
      calls.push(call)
      return respond(call)
    },
    async httpRequest(options) {
      const chunks = []
      for await (const chunk of Buffer.isBuffer(options.body) ? [options.body] : options.body) chunks.push(chunk)
      puts.push({ ...options, sent: Buffer.concat(chunks).toString() })
      return put(puts.length)
    },
    assertBinaryData: (_, name) => {
      assert.equal(name, 'data')
      return binary
    },
    getBinaryDataBuffer: async () => Buffer.from(binary.data, 'base64'),
    getBinaryStream: async () => Readable.from([Buffer.from(f.upload.bytes)])
  }
  const context = {
    getInputData: () => [{ json: upstream }],
    getNodeParameter: (key, _index, fallback) => ({ workspaceId, ...params })[key] ?? fallback,
    getNode: () => ({ id: 'fixture-step', name: 'Maeve Social', type: 'maeve', typeVersion }),
    getWorkflow: () => ({ id: 'fixture-workflow' }),
    continueOnFail: () => continueOnFail,
    helpers
  }
  return { calls, puts, run: async () => (await new Maeve().execute.call(context))[0].map(item => item.json) }
}

/** Lost replies are retried after a pause, which these cases skip. */
async function withoutWaiting(run) {
  const real = globalThis.setTimeout
  globalThis.setTimeout = callback => real(callback, 0)
  try {
    return await run()
  } finally {
    globalThis.setTimeout = real
  }
}
const sent = ({ method, path, body }) => ({ method, path, body })
const key = call => call.headers['Idempotency-Key']

// Uploads

const image = {
  mimeType: f.upload.contentType,
  fileName: f.upload.filename,
  data: Buffer.from(f.upload.bytes).toString('base64')
}
const upload = { operation: 'upload_file', sourceRecordId: 'row:104', binaryPropertyName: 'data' }
const uploadReply = (call, session = f.upload.session) => ({
  data: call.path.endsWith('/complete') ? f.upload.completed : session
})

test('uploads a file held in the item or stored by n8n, and never sends the Maeve key to storage', async () => {
  const keys = []
  for (const binary of [image, { ...image, data: 'filesystem-v2', id: 'filesystem-v2:stored' }]) {
    const run = step(upload, uploadReply, { binary })
    const [output] = await run.run()
    assert.deepEqual([output.mediaId, output.status, output.maeveMediaRequired], [f.upload.completed.id, 'ready', true])
    assert.deepEqual(run.calls.map(sent), [
      {
        method: 'POST',
        path: f.upload.path,
        body: {
          filename: f.upload.filename,
          contentType: f.upload.contentType,
          fileSize: f.upload.bytes.length,
          sha256: f.upload.sha256
        }
      },
      { method: 'POST', path: `${f.upload.path}/${f.upload.session.sessionId}/complete`, body: {} }
    ])
    assert.equal(run.puts.length, 1)
    const [put] = run.puts
    assert.equal(put.sent, f.upload.bytes)
    assert.deepEqual([put.url, put.method, put.disableFollowRedirect], [f.upload.session.uploadUrl, 'PUT', true])
    // The URL is signed for the type Maeve settled on, not for the alias n8n reported.
    assert.deepEqual(put.headers, { 'Content-Type': 'image/jpeg', 'Content-Length': String(f.upload.bytes.length) })
    keys.push(key(run.calls[0]))
  }
  assert.equal(keys[0], keys[1])
  assert.match(keys[0], /^maeve-n8n-v1-[\da-f]{64}$/)
})

test('a run after a lost reply finishes the same upload, and a finished one is not sent again', async () => {
  const first = step(
    upload,
    call => {
      if (call.path.endsWith('/complete')) throw lost()
      return { data: f.upload.session }
    },
    { binary: image }
  )
  await withoutWaiting(() => assert.rejects(first.run, /could not confirm/))
  assert.equal(first.calls.filter(call => call.path.endsWith('/complete')).length, 3)

  const second = step(upload, call => uploadReply(call, f.upload.finishedSession), { binary: image })
  assert.equal((await second.run())[0].mediaId, f.upload.completed.id)
  assert.equal(second.puts.length, 0)
  assert.equal(key(second.calls[0]), key(first.calls[0]))

  const interrupted = step(upload, uploadReply, {
    binary: image,
    put: count => {
      if (count === 1) throw lost()
      return {}
    }
  })
  await interrupted.run()
  assert.deepEqual(
    interrupted.puts.map(put => put.sent),
    [f.upload.bytes, f.upload.bytes]
  )
})

test('a failed upload names no address, stays out of the Media Room and cannot become a text post', async () => {
  const failing = {
    binary: image,
    put: () => {
      throw lost()
    }
  }
  await assert.rejects(step(upload, uploadReply, failing).run, error => {
    assert.match(error.message, /did not finish/)
    assert.doesNotMatch(
      JSON.stringify([error.message, error.description ?? '', error.cause ?? '']),
      /signature|uploads\.example/
    )
    return true
  })
  const [failure] = await step(upload, uploadReply, { ...failing, continueOnFail: true }).run()
  assert.equal(failure.maeveMediaRequired, true)
  assert.equal(failure.mediaId, undefined)
  for (const mediaMode of ['text_only', 'media_required']) {
    const next = step({ ...draft, operation: 'create_draft', mediaMode, mediaIds: '' }, () => ({}), {
      upstream: failure
    })
    await assert.rejects(next.run)
    assert.equal(next.calls.length, 0)
  }

  const [ready] = await step(upload, uploadReply, { binary: image }).run()
  const next = step(
    { ...draft, operation: 'create_draft', mediaMode: 'media_required', mediaIds: ready.mediaId },
    () => ({ data: { id: post.id } }),
    { upstream: ready }
  )
  await next.run()
  assert.deepEqual(next.calls[0].body.contentMedia, [{ mediaId: ready.mediaId, order: 0 }])

  const insecure = step(
    upload,
    call => uploadReply(call, { ...f.upload.session, uploadUrl: 'http://uploads.example.test' }),
    { binary: image }
  )
  await assert.rejects(insecure.run)
  assert.equal(insecure.puts.length, 0)
  const empty = step(upload, uploadReply, { binary: { ...image, data: '' } })
  await assert.rejects(empty.run, /empty/)
  assert.equal(empty.calls.length, 0)
})

// Several accounts

const several = (ids, overrides = {}) => ({
  ...draft,
  operation: 'create_draft',
  accountMode: 'several',
  mediaMode: 'text_only',
  mediaIds: '',
  integrationIds: ids,
  ...overrides
})
const maeve =
  (create, content = {}) =>
  call => {
    if (call.path.endsWith('/integrations')) return { data: f.accounts }
    if (call.path.endsWith('/capabilities')) return { data: { content } }
    return create(call)
  }
const creates = run => run.calls.filter(call => call.method === 'POST')
const saved = call => ({ data: { id: `post-${call.body.integrationId}`, status: 'draft' } })

test('gives each account the post and key one account would have, in any order', async () => {
  const run = step(several([linkedin.id, instagram.id]), maeve(saved))
  const results = await run.run()
  assert.deepEqual(
    results.map(({ integrationId, id, outcome, account }) => ({ integrationId, id, outcome, account })),
    [linkedin, instagram].map(account => ({
      integrationId: account.id,
      id: `post-${account.id}`,
      outcome: 'accepted',
      account: `${account.displayName} · ${account.platform}`
    }))
  )
  const keys = Object.fromEntries(creates(run).map(call => [call.body.integrationId, key(call)]))
  const reversed = step(several(`${instagram.id}, ${linkedin.id}`), maeve(saved))
  await reversed.run()
  for (const call of creates(reversed)) assert.equal(key(call), keys[call.body.integrationId])

  const one = step({ ...several([]), accountMode: 'one', integrationId: linkedin.id }, saved)
  await one.run()
  assert.equal(key(one.calls[0]), keys[linkedin.id])
  assert.deepEqual(one.calls[0].body, creates(run)[0].body)
})

test('checks every account before sending the first post', async () => {
  const schedule = { operation: 'schedule_post', scheduledAt: '2030-07-01T09:00:00Z' }
  for (const [params, content, says] of [
    [several([linkedin.id, expired.id]), {}, /not connected.*Nothing was sent/],
    [several([linkedin.id, workspaceId]), {}, /not in this workspace/],
    [several([linkedin.id, linkedin.id]), {}, /once/],
    [several([]), {}, /at least one/],
    [several([linkedin.id, instagram.id], { additionalFields: { settings: '{"boardId":"1"}' } }), {}, /one platform/],
    [several([linkedin.id, instagram.id], schedule), { requiresMedia: true }, /needs media/],
    [several([linkedin.id], schedule), { requiresTitle: true }, /needs a title/],
    [
      several([linkedin.id], { ...schedule, mediaMode: 'media_required', mediaIds: draft.mediaIds.join() }),
      { maxMedia: 0 },
      /up to 0 media/
    ]
  ]) {
    const run = step(params, maeve(saved, content))
    await assert.rejects(run.run, says)
    assert.equal(creates(run).length, 0)
  }
})

test('keeps saved posts after a partial failure and finishes the rest on the next run', async () => {
  const stored = new Map()
  const attempts = []
  const server = blocked =>
    maeve(call => {
      const account = call.body.integrationId
      attempts.push(account)
      if (blocked.lost === account) {
        // Saved, but the reply never arrives.
        if (!stored.has(key(call))) stored.set(key(call), `post-${account}`)
        throw lost()
      }
      if (blocked.refused === account) throw refused(400, 'VALIDATION_ERROR')
      if (!stored.has(key(call))) stored.set(key(call), `post-${account}`)
      return { data: { id: stored.get(key(call)), status: 'draft' } }
    })
  const ids = [linkedin.id, instagram.id, second.id]
  const blocked = { lost: instagram.id, refused: second.id }

  const rows = await withoutWaiting(() => step(several(ids), server(blocked), { continueOnFail: true }).run())
  assert.deepEqual(
    rows.map(row => row.outcome),
    ['accepted', 'unknown', 'failed']
  )
  assert.deepEqual(
    rows.map(row => Boolean(row.error)),
    [false, true, true]
  )
  assert.equal(attempts.filter(id => id === instagram.id).length, 3)

  await withoutWaiting(() =>
    assert.rejects(step(several(ids), server(blocked)).run, error => {
      assert.match(error.message, /Saved 1 of 3 posts.*same record ID/)
      assert.match(error.description, new RegExp(`Saved: Studio · linkedin, post post-${linkedin.id}`))
      assert.match(error.description, /Not confirmed: Studio photos/)
      assert.match(error.description, /Not saved: Second studio/)
      assert.doesNotMatch(error.description, /Raw server|Fixture connection/)
      return true
    })
  )

  const recovered = await step(several([...ids].reverse()), server({})).run()
  assert.deepEqual(
    recovered.map(row => row.outcome),
    ['accepted', 'accepted', 'accepted']
  )
  assert.equal(stored.size, 3)
})

test('waits for a post still being saved, and stops the rest when Maeve asks it to slow down', async () => {
  let tries = 0
  const waiting = step(
    several([linkedin.id]),
    maeve(call => {
      if (++tries === 1) throw refused(409, 'IDEMPOTENCY_IN_PROGRESS', { retryAfterSeconds: 2 })
      return saved(call)
    })
  )
  assert.equal((await withoutWaiting(waiting.run))[0].outcome, 'accepted')

  const limited = step(
    several([linkedin.id, instagram.id, second.id]),
    maeve(call => {
      if (call.body.integrationId === instagram.id) throw refused(429, 'RATE_LIMIT_EXCEEDED')
      return saved(call)
    }),
    { continueOnFail: true }
  )
  const limitedRows = await limited.run()
  assert.match(limitedRows[2].error, /previous run may have saved/)
  assert.deepEqual(
    limitedRows.map(row => row.outcome),
    ['accepted', 'failed', 'not_sent']
  )
  assert.equal(creates(limited).length, 2)
})

// Lists

test('lists posts across pages with filters and never repeats a post that moved to the next page', async () => {
  const all = Array.from({ length: 230 }, (_, index) => ({ id: `post-${index}` }))
  const server = call => {
    const { limit, offset } = call.qs
    // One post was created after the first page was read.
    const rows = offset ? [{ id: 'new' }, ...all] : all
    return { data: rows.slice(offset, offset + limit), meta: { limit, offset, hasMore: offset + limit < rows.length } }
  }
  const every = step({ operation: 'list_posts', returnAll: true, filters: f.list.filters }, server)
  assert.deepEqual(
    (await every.run()).map(row => row.id),
    all.map(row => row.id)
  )
  assert.deepEqual(
    every.calls.map(call => call.qs),
    [0, 100, 200].map(offset => ({ ...f.list.filters, limit: 100, offset }))
  )
  assert.equal(every.calls[0].path, f.list.path)

  const some = step({ operation: 'list_posts', limit: 120 }, server)
  assert.equal((await some.run()).length, 119)
  assert.deepEqual(
    some.calls.map(call => [call.qs.limit, call.qs.offset]),
    [
      [100, 0],
      [20, 100]
    ]
  )
  const none = step({ operation: 'list_posts' }, () => ({ data: [], meta: { hasMore: false } }))
  assert.deepEqual(await none.run(), [])
  const endless = step({ operation: 'list_posts', returnAll: true }, call => ({
    data: [{ id: `post-${call.qs.offset}` }],
    meta: { hasMore: true }
  }))
  await assert.rejects(endless.run, /More than 5000 posts/)
})

// Times and the queue

/** A post Maeve holds. A change named by `lose` is made and its reply dropped. */
function held(initial = {}, { lose, refuse, currentVersionId } = {}) {
  const state = { ...post, ...initial }
  const changes = []
  const respond = call => {
    if (call.method === 'GET') {
      if (call.path.endsWith('/versions')) return { data: [], meta: { currentVersionId } }
      if (call.path.endsWith('/queue')) return { data: { accounts: [{ status: 'paused' }] } }
      return { data: { ...state } }
    }
    changes.push(sent(call))
    if (refuse) throw refuse
    if (call.path.endsWith('/queue/items'))
      Object.assign(state, { status: 'scheduled', scheduleMode: 'queued', scheduledAt: f.queue.added.scheduledAt })
    else
      Object.assign(state, {
        scheduledAt: call.body.scheduledAt ?? null,
        scheduleMode: 'fixed',
        status: call.body.scheduledAt ? 'scheduled' : 'draft'
      })
    if (lose) throw lost()
    return {
      data: call.path.endsWith('/queue/items') ? { added: [f.queue.added] } : { id: state.id, status: state.status }
    }
  }
  return { changes, respond }
}
const reschedule = { operation: 'reschedule_post', contentId: post.id, scheduledAt: f.reschedule.scheduledAt }

test('moves a post once, from the state it read, and answers a repeat without writing', async () => {
  for (const lose of [false, true]) {
    const server = held({}, { lose })
    const [output] = await step(reschedule, server.respond).run()
    assert.deepEqual(
      [output.changed, output.previousScheduledAt, output.scheduledAt],
      [true, post.scheduledAt, new Date(f.reschedule.scheduledAt).toISOString()]
    )
    const [again] = await step(
      { ...reschedule, timeOptions: { expectedScheduledAt: post.scheduledAt } },
      server.respond
    ).run()
    assert.equal(again.changed, false)
    assert.deepEqual(server.changes, [f.reschedule.request])
  }
  // The same instant written with another offset is the same time.
  const same = held()
  await step({ ...reschedule, scheduledAt: f.reschedule.sameTimeElsewhere }, same.respond).run()
  assert.deepEqual(same.changes, [])
})

test('names the version under review, and stops on a changed time or a post that is not scheduled', async () => {
  const { reviewLifecycle, currentVersionId } = f.reviewed
  const reviewed = held({ reviewLifecycle }, { currentVersionId })
  await step(reschedule, reviewed.respond).run()
  assert.equal(reviewed.changes[0].body.expectedItems[0].expectedVersionId, currentVersionId)

  for (const [state, params] of [
    [{}, { timeOptions: { expectedScheduledAt: '2030-07-05T09:00:00Z' } }],
    [{ status: 'draft', scheduledAt: null }, {}],
    [{ status: 'failed' }, {}],
    [{ status: 'sent' }, {}],
    [{}, { scheduledAt: '2030-07-02T19:00:00' }]
  ]) {
    const server = held(state)
    await assert.rejects(step({ ...reschedule, ...params }, server.respond).run)
    assert.deepEqual(server.changes, [])
  }
})

test('returns a post to drafts once, through the queue when it is waiting, and never touches a sent post', async () => {
  const cancel = { operation: 'cancel_post', contentId: post.id }
  const scheduled = held({}, { lose: true })
  assert.deepEqual(
    (({ status, changed, scheduledAt }) => ({ status, changed, scheduledAt }))(
      (await step(cancel, scheduled.respond).run())[0]
    ),
    {
      status: 'draft',
      changed: true,
      scheduledAt: null
    }
  )
  assert.equal((await step(cancel, scheduled.respond).run())[0].changed, false)
  assert.deepEqual(scheduled.changes, [f.cancel.request])

  const waiting = held({ status: 'draft', scheduledAt: null, scheduleMode: 'queued' })
  await step(cancel, waiting.respond).run()
  assert.deepEqual(waiting.changes, [f.cancel.waitingRequest])

  const published = held({ status: 'sent' })
  await assert.rejects(step(cancel, published.respond).run, /already sent/)
  assert.deepEqual(published.changes, [])
})

test('adds a draft to the queue once and says when the account is paused', async () => {
  const queue = { operation: 'add_to_queue', contentId: post.id }
  const idle = { status: 'draft', scheduledAt: null }
  for (const lose of [false, true]) {
    const server = held(idle, { lose })
    const [output] = await step(queue, server.respond).run()
    assert.deepEqual(
      [output.status, output.scheduledAt, output.accountStatus, output.changed],
      ['scheduled', f.queue.added.scheduledAt, 'paused', true]
    )
    const [again] = await step(queue, server.respond).run()
    assert.deepEqual([again.scheduledAt, again.changed], [f.queue.added.scheduledAt, false])
    assert.deepEqual(server.changes, [f.queue.request])
  }
})

test('explains each refusal without repeating what the server said', async () => {
  for (const { status, code, says, on } of f.errors) {
    const error = refused(status, code)
    const run =
      on === 'upload'
        ? step(
            upload,
            () => {
              throw error
            },
            { binary: image }
          )
        : step(
            on === 'queue' ? { operation: 'add_to_queue', contentId: post.id } : reschedule,
            held(on === 'queue' ? { status: 'draft', scheduledAt: null } : {}, { refuse: error }).respond
          )
    await assert.rejects(run.run, failure => {
      assert.match(failure.message, new RegExp(says))
      assert.doesNotMatch(failure.message, /Raw server/)
      return true
    })
  }
})

// Edits and reads

test('a missing analytics snapshot is distinct from a failed or empty post lookup', async () => {
  const read = operation => step({ operation, contentId: post.id }, () => ({ data: null })).run()
  assert.deepEqual(await read('get_post_analytics'), [{ contentId: post.id, status: 'no_results_yet' }])
  await assert.rejects(read('get_content'))
})

test('changing a board preserves the link already on the post', async () => {
  const link = 'https://example.test/collection'
  const edit = step(
    { operation: 'update_post', contentId: post.id, updateFields: { settings: { boardId: 'new' } } },
    () => ({ data: { ...post, settings: { link, boardId: 'old' } } })
  )
  await edit.run()
  assert.deepEqual(edit.calls[1].body, { settings: { boardId: 'new', link }, expectedUpdatedAt: post.updatedAt })
})

test('changes only the fields given, and an empty mapping never clears text or media', async () => {
  const { caption, mediaIds } = f.update.input
  const update = { operation: 'update_post', contentId: post.id }
  const params = { ...update, updateFields: { caption, mediaIds: mediaIds.join() } }
  const run = step(params, ({ method }) => ({ data: method === 'GET' ? post : { id: post.id } }))
  await run.run()
  assert.deepEqual(run.calls.map(sent), [
    { method: 'GET', path: f.update.request.path, body: undefined },
    f.update.request
  ])
  const uncertain = step(params, ({ method }) => {
    if (method === 'GET') return { data: post }
    throw lost()
  })
  await assert.rejects(uncertain.run, /may have been saved/)
  assert.deepEqual(
    uncertain.calls.map(call => call.method),
    ['GET', 'PATCH']
  )
  for (const [updateFields, upstream] of [
    [{}, {}],
    [{ caption: ' ' }, {}],
    [{ mediaIds: '' }, {}],
    [{ caption, mediaIds: `${mediaIds[0]},` }, {}],
    [{ settings: '[1]' }, {}],
    // The failed file from the step before must stop the edit too.
    [{ caption }, { maeveMediaRequired: true, status: 'failed' }]
  ]) {
    const blocked = step({ ...update, updateFields }, () => ({}), { upstream })
    await assert.rejects(blocked.run)
    assert.equal(blocked.calls.length, 0)
  }
})

test('sends platform choices with a new post and reads requirements, options and analytics', async () => {
  const settings = { boardId: 'board-1' }
  const additionalFields = {
    postType: 'reel',
    publishTitle: 'Autumn',
    firstComment: '',
    settings: JSON.stringify(settings)
  }
  const run = step(
    {
      ...draft,
      operation: 'create_draft',
      mediaMode: 'media_required',
      mediaIds: draft.mediaIds.join(),
      additionalFields
    },
    saved
  )
  await run.run()
  const { postType, publishTitle, firstComment, settings: sentSettings } = run.calls[0].body
  assert.deepEqual([postType, publishTitle, firstComment, sentSettings], ['reel', 'Autumn', undefined, settings])

  const base = `/v1/workspaces/${workspaceId}`
  for (const [params, expected] of [
    [
      { operation: 'get_requirements', integrationId: linkedin.id },
      ['GET', `${base}/integrations/${linkedin.id}/capabilities`]
    ],
    [
      { operation: 'get_platform_options', integrationId: linkedin.id, optionKey: 'pinterest-boards' },
      ['POST', `${base}/integrations/${linkedin.id}/options/pinterest-boards`]
    ],
    [{ operation: 'get_post_analytics', contentId: post.id }, ['GET', `${base}/analytics/posts/${post.id}`]]
  ]) {
    const read = step(params, () => ({ data: { ok: true } }))
    assert.deepEqual(await read.run(), [{ ok: true }])
    assert.deepEqual(
      read.calls.map(call => [call.method, call.path]),
      [expected]
    )
  }
  await assert.rejects(step({ operation: 'get_platform_options', integrationId: linkedin.id, optionKey: '../x' }).run)
})

test("n8n's own resolver keeps saved steps, and offers new ones their operations by resource", () => {
  const { description } = new Maeve()
  const resolve = (typeVersion, parameters) => {
    const node = { id: 'step', name: 'Maeve Social', type: 'maeve', typeVersion, position: [0, 0], parameters }
    const resolved = NodeHelpers.getNodeParameters(description.properties, parameters, true, false, node, description)
    const issues = NodeHelpers.getNodeParametersIssues(
      description.properties,
      { ...node, parameters: resolved },
      description
    )
    return { resolved, issues: Object.keys(issues?.parameters ?? {}) }
  }
  const { integrationId, sourceRecordId, caption } = draft
  // Every action a saved step could hold still resolves to itself, with no resource added.
  const savedSteps = {
    create_draft: { integrationId, sourceRecordId, caption },
    schedule_post: { integrationId, sourceRecordId, caption, scheduledAt: '2030-07-01T09:00:00Z' },
    publish_now: { integrationId, sourceRecordId, caption },
    get_content: { contentId: post.id },
    start_import: { sourceRecordId, url: 'https://cdn.example.com/a.png' },
    get_import: { importId: post.id }
  }
  for (const [operation, fields] of Object.entries(savedSteps)) {
    const { resolved, issues } = resolve(1, { operation, workspaceId, ...fields })
    assert.equal(resolved.operation, operation)
    assert.equal(Object.hasOwn(resolved, 'resource'), false)
    assert.equal(Object.hasOwn(resolved, 'accountMode'), false)
    for (const [name, value] of Object.entries(fields)) assert.equal(resolved[name], value)
    assert.deepEqual(issues, [])
  }

  const several = resolve(2, {
    resource: 'post',
    operation: 'create_draft',
    workspaceId,
    accountMode: 'several',
    integrationIds: [linkedin.id],
    mediaMode: 'text_only',
    sourceRecordId,
    caption
  })
  assert.deepEqual(several.resolved.integrationIds, [linkedin.id])
  assert.equal(Object.hasOwn(several.resolved, 'integrationId'), false)
  assert.deepEqual(several.issues, [])
  assert.deepEqual(resolve(2, { resource: 'media', operation: 'upload_file', workspaceId, sourceRecordId }).issues, [])
  assert.deepEqual(
    resolve(2, { resource: 'account', operation: 'get_requirements', workspaceId, integrationId }).issues,
    []
  )

  const offered = description.properties
    .filter(({ name, displayOptions }) => name === 'operation' && displayOptions.show['@version'].includes(2))
    .flatMap(({ options }) => options.map(({ value }) => value))
  assert.equal(new Set(offered).size, offered.length)
  for (const operation of Object.keys(savedSteps)) assert.ok(offered.includes(operation))
})

test('uploads keep the chosen folder and retry key when moved to Additional Fields', async () => {
  const fields = { folderId: workspaceId, automationLabel: 'assets' }
  const saved = step({ ...upload, ...fields }, uploadReply, { binary: image })
  const added = step({ ...upload, additionalFields: fields }, uploadReply, { typeVersion: 3, binary: image })
  await saved.run()
  await added.run()
  assert.deepEqual(added.calls[1].body, { folderId: fields.folderId })
  assert.deepEqual(added.calls.map(sent), saved.calls.map(sent))
  assert.equal(key(added.calls[0]), key(saved.calls[0]))
})
