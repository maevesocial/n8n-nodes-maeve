const assert = require('node:assert/strict')
const { test } = require('node:test')
const actions = require('./fixtures/actions.json')
const { Maeve } = require('../dist/nodes/Maeve/Maeve.node.js')

function nodeParameters(fixture, overrides = {}) {
  return {
    operation: fixture.action,
    ...fixture.input,
    mediaIds: fixture.input.mediaIds?.join(', ') ?? '',
    ...overrides
  }
}

function execution(
  items,
  respond,
  {
    workflowId = items[0]?.workflowId ?? 'fixture-workflow',
    nodeId = items[0]?.stepId ?? 'fixture-step',
    continueOnFail = false,
    executionId = 'fixture-run'
  } = {}
) {
  const calls = []
  const context = {
    getInputData: () => items.map(item => ({ json: item.upstream ?? {} })),
    getNodeParameter: (key, index, fallback) => items[index][key] ?? fallback,
    getNode: () => ({ id: nodeId, name: 'Maeve Social', type: 'maeve', typeVersion: 1 }),
    getWorkflow: () => ({ id: workflowId, name: 'Fixture workflow', active: false }),
    getExecutionId: () => executionId,
    continueOnFail: () => continueOnFail,
    helpers: {
      async httpRequestWithAuthentication(credentialName, options) {
        assert.equal(credentialName, 'maeveApi')
        calls.push(options)
        return respond(options, calls.length - 1)
      }
    }
  }
  return { calls, run: () => new Maeve().execute.call(context) }
}

const header = (request, name) =>
  Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]

for (const fixture of [...actions.writes, actions.read]) {
  test(`maps ${fixture.action} to the shared request and response`, async () => {
    const workflow = execution([nodeParameters(fixture)], () => fixture.response.body)
    assert.deepEqual(await workflow.run(), [[{ json: fixture.response.body.data, pairedItem: { item: 0 } }]])
    assert.equal(workflow.calls.length, 1)
    const [request] = workflow.calls
    assert.equal(request.method, fixture.request.method)
    assert.equal(new URL(request.url, request.baseURL).pathname, fixture.request.path)
    if (fixture.request.body) {
      assert.deepEqual(request.body, fixture.request.body)
      assert.match(header(request, 'Idempotency-Key'), /^maeve-n8n-v1-[\da-f]{64}$/)
    } else {
      assert.ok(request.body === undefined)
      assert.ok(header(request, 'Idempotency-Key') === undefined)
    }
  })
}

test('keeps a lost-response retry stable and gives each distinct operation its own key', async () => {
  const fixture = actions.writes.find(({ action }) => action === actions.replay.action)
  const params = nodeParameters(fixture)
  const first = execution([params], () => {
    throw new Error('Fixture connection closed')
  })
  await assert.rejects(first.run)
  assert.equal(first.calls.length, 1)
  const firstRequest = first.calls[0]
  const firstKey = header(firstRequest, 'Idempotency-Key')

  for (const { runId } of actions.replay.sameKeyCases) {
    const retry = execution([params], () => actions.replay.completedReplay.body, { executionId: runId })
    assert.deepEqual(await retry.run(), [[{ json: fixture.response.body.data, pairedItem: { item: 0 } }]])
    assert.equal(header(retry.calls[0], 'Idempotency-Key'), firstKey)
    assert.deepEqual(retry.calls[0].body, firstRequest.body)
  }

  for (const { action, inputOverride = {} } of actions.replay.differentKeyCases) {
    const operation = action ?? fixture.action
    const otherParams = {
      ...params,
      ...inputOverride,
      operation,
      ...(operation === 'schedule_post' ? { scheduledAt: '2030-07-01T09:00:00Z' } : {})
    }
    const distinct = execution([otherParams], () => fixture.response.body)
    await distinct.run()
    assert.notEqual(header(distinct.calls[0], 'Idempotency-Key'), firstKey)
  }

  const changed = execution([nodeParameters(fixture, { caption: 'Changed after the first attempt.' })], () => {
    const error = new Error('The first request used different input.')
    error.httpCode = '409'
    throw error
  })
  await assert.rejects(changed.run)
  assert.equal(changed.calls.length, 1)
  assert.equal(header(changed.calls[0], 'Idempotency-Key'), firstKey)
})

test('validates schedule dates and required record identity before sending requests', async () => {
  const scheduled = actions.writes.find(({ action }) => action === 'schedule_post')
  for (const fixture of actions.invalidWrites.filter(({ action }) => action === 'schedule_post')) {
    const params = nodeParameters(scheduled, fixture.override)
    for (const field of fixture.omit ?? []) delete params[field]
    const workflow = execution([params], () => {
      throw new Error('A locally rejected schedule must never reach the API')
    })
    await assert.rejects(workflow.run, /timezone offset/)
    assert.equal(workflow.calls.length, 0)
  }

  const draft = actions.writes.find(({ action }) => action === 'create_draft')
  const missingId = execution([nodeParameters(draft, { sourceRecordId: '  ' })])
  await assert.rejects(missingId.run, /permanent record ID/)
  assert.equal(missingId.calls.length, 0)

  const unsaved = execution([nodeParameters(draft)], undefined, { workflowId: '' })
  await assert.rejects(unsaved.run, /stable automation label/)
  assert.equal(unsaved.calls.length, 0)
})

test('keeps the key stable when a labelled workflow becomes saved', async () => {
  const fixture = actions.writes.find(({ action }) => action === 'create_draft')
  const params = nodeParameters(fixture, { automationLabel: 'calendar-to-draft' })
  const unsaved = execution([params], () => fixture.response.body, { workflowId: '' })
  const saved = execution([params], () => fixture.response.body, { workflowId: 'saved-id' })
  await unsaved.run()
  await saved.run()
  assert.equal(header(unsaved.calls[0], 'Idempotency-Key'), header(saved.calls[0], 'Idempotency-Key'))
})

test('keeps mixed batch results paired and does not replay completed items', async () => {
  const fixture = actions.writes.find(({ action }) => action === 'create_draft')
  const workflow = execution(
    [
      nodeParameters(fixture),
      nodeParameters(fixture, { sourceRecordId: '', caption: 'Intentionally missing a source record' }),
      nodeParameters(fixture, { sourceRecordId: 'next-record' })
    ],
    (_, index) => ({ ...fixture.response.body, data: { ...fixture.response.body.data, row: index } }),
    { continueOnFail: true }
  )

  assert.deepEqual(await workflow.run(), [
    [
      { json: { ...fixture.response.body.data, row: 0 }, pairedItem: { item: 0 } },
      {
        json: { error: 'Enter a permanent record ID from your source, such as an order number.' },
        pairedItem: { item: 1 }
      },
      { json: { ...fixture.response.body.data, row: 1 }, pairedItem: { item: 2 } }
    ]
  ])
  assert.equal(workflow.calls.length, 2)
  assert.notEqual(header(workflow.calls[0], 'Idempotency-Key'), header(workflow.calls[1], 'Idempotency-Key'))
})

test('replays the source key, requires a ready import and never sends an empty media mapping', async () => {
  const f = require('./fixtures/media.json')
  const start = { operation: 'start_import', ...f.input }
  const submit = execution([start, start], () => ({ data: f.queued }))
  await submit.run()
  const [a, b] = submit.calls
  assert.ok(a.url.endsWith('/media/import'))
  assert.deepEqual(a.body, { url: f.input.url, folderId: f.input.folderId })
  assert.ok(a.headers['Idempotency-Key'])
  assert.deepEqual(a.headers, b.headers)
  const check = { operation: 'get_import', workspaceId: start.workspaceId, importId: f.queued.id }
  for (const data of [f.queued, f.processing, f.failed, { ...f.ready, mediaId: null }]) {
    await assert.rejects(execution([check], () => ({ data })).run())
  }
  const [[{ json }]] = await execution([check], () => ({ data: f.ready })).run()
  assert.equal(json.mediaId, f.ready.mediaId)
  const params = nodeParameters(
    actions.writes.find(w => w.action === 'schedule_post'),
    { requireMedia: true, mediaIds: '' }
  )
  const blocked = execution([params], () => ({}))
  await assert.rejects(blocked.run(), /requires a ready/)
  assert.equal(blocked.calls.length, 0)
  const [[pending]] = await submit.run()
  const [[failure]] = await execution([check], () => ({ data: f.failed }), { continueOnFail: true }).run()
  for (const upstream of [pending.json, failure.json, json]) {
    const unsafe = execution([{ ...params, requireMedia: false, upstream }], () => ({}))
    await assert.rejects(unsafe.run(), /Get Imported Media/)
    assert.equal(unsafe.calls.length, 0)
  }
  const schedule = execution([{ ...params, upstream: json, mediaIds: json.mediaId }], () => ({
    data: { id: 'scheduled' }
  }))
  await schedule.run()
  assert.deepEqual(schedule.calls[0].body.contentMedia, [{ mediaId: f.ready.mediaId, order: 0 }])
})

test('new nodes group operations by resource and saved v1 nodes retain every original operation', () => {
  const { properties, version } = new Maeve().description
  assert.deepEqual(version, [1, 1.1])
  const operations = (v, resource) => properties.filter(p => p.name === 'operation' &&
    p.displayOptions.show['@version'].includes(v) && p.displayOptions.show.resource?.[0] === resource)
    .flatMap(p => p.options.map(o => o.value))
  const post = operations(1.1, 'post')
  const media = operations(1.1, 'mediaImport')
  assert.deepEqual(post, ['create_draft', 'get_content', 'publish_now', 'schedule_post'])
  assert.deepEqual(media, ['get_import', 'start_import'])
  assert.deepEqual(operations(1).sort(), [...post, ...media].sort())
})
