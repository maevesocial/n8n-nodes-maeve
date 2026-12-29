const assert = require('node:assert/strict')
const { test } = require('node:test')
const { NodeHelpers } = require('n8n-workflow')
const actions = require('./fixtures/actions.json')
const modes = require('./fixtures/media-modes.json')
const { Maeve } = require('../dist/nodes/Maeve/Maeve.node.js')

const mediaStops = {
  contradiction: /set to Text only/,
  missing: /requires a ready/,
  partial: /mapped media items is empty/,
  invalid: /valid Media Room ID/,
  choice: /Choose Text only or Media required/
}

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
    executionId = 'fixture-run',
    typeVersion = 1
  } = {}
) {
  const calls = []
  const context = {
    getInputData: () => items.map(item => ({ json: item.upstream ?? {} })),
    getNodeParameter: (key, index, fallback) => items[index][key] ?? fallback,
    getNode: () => ({ id: nodeId, name: 'Maeve Social', type: 'maeve', typeVersion }),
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

for (const [typeVersion, cases] of [
  [2, modes.cases],
  [1, modes.saved]
]) {
  for (const { name, mediaMode, requireMedia, mediaIds, sends, stops } of cases) {
    test(`version ${typeVersion} ${sends ? 'sends' : 'stops'} ${name}`, async () => {
      for (const fixture of actions.writes) {
        const params = nodeParameters(fixture, { mediaMode, requireMedia, mediaIds: mediaIds.join(',') })
        const workflow = execution([params], () => fixture.response.body, { typeVersion })
        if (stops) {
          await assert.rejects(workflow.run, mediaStops[stops])
          assert.equal(workflow.calls.length, 0)
          continue
        }
        await workflow.run()
        assert.deepEqual(
          workflow.calls[0].body.contentMedia,
          sends.length ? sends.map((mediaId, order) => ({ mediaId, order })) : undefined
        )
      }
    })
  }
}

test('a mapping that resolves to nothing stops a media step and leaves a text step alone', async () => {
  const fixture = actions.writes.find(({ action }) => action === 'schedule_post')
  for (const mediaIds of [undefined, null]) {
    const params = nodeParameters(fixture, { mediaIds })
    const blocked = execution([{ ...params, mediaMode: 'media_required' }], undefined, { typeVersion: 2 })
    await assert.rejects(blocked.run, /requires a ready/)
    assert.equal(blocked.calls.length, 0)
    const text = execution([{ ...params, mediaMode: 'text_only' }], () => fixture.response.body, { typeVersion: 2 })
    await text.run()
    assert.deepEqual(text.calls[0].body, fixture.request.body)
  }
})

test('neither media nor text-only steps can publish a failed or pending import', async () => {
  const f = require('./fixtures/media.json')
  const fixture = actions.writes.find(({ action }) => action === 'schedule_post')
  const check = { operation: 'get_import', workspaceId: f.input.workspaceId, importId: f.queued.id }
  for (const data of [f.queued, f.processing, f.failed]) {
    const [[{ json: upstream }]] = await execution([check], () => ({ data }), { continueOnFail: true }).run()
    for (const mediaIds of ['', f.ready.mediaId]) {
      const params = nodeParameters(fixture, { mediaMode: 'media_required', mediaIds, upstream })
      const blocked = execution([params], undefined, { typeVersion: 2 })
      await assert.rejects(blocked.run, /Media Room ID/)
      assert.equal(blocked.calls.length, 0)
    }
    const fallback = nodeParameters(fixture, { mediaMode: 'text_only', mediaIds: '', upstream })
    const text = execution([fallback], () => fixture.response.body, { typeVersion: 2 })
    await assert.rejects(text.run, /comes from a media import/)
    assert.equal(text.calls.length, 0)
  }
})

test('new steps require media until text is chosen, and saved steps keep the fields they were built with', () => {
  const { description } = new Maeve()
  assert.deepEqual(description.version, [1, 2, 3])
  assert.equal(description.defaultVersion, 3)
  const fields = (version, mode) =>
    description.properties
      .filter(({ displayOptions: { show = {} } = {} }) => {
        const shown = { '@version': version, operation: 'schedule_post', mediaMode: mode }
        return Object.entries(show).every(([key, values]) => values.includes(shown[key]))
      })
      .map(({ name }) => name)
      .filter(name => ['mediaMode', 'mediaIds', 'requireMedia'].includes(name))
      .sort()
  assert.deepEqual(fields(1), ['mediaIds', 'requireMedia'])
  assert.deepEqual(fields(2, 'text_only'), ['mediaMode'])
  assert.deepEqual(fields(2, 'media_required'), ['mediaIds', 'mediaMode'])
  const mode = description.properties.find(({ name }) => name === 'mediaMode')
  assert.equal(mode.required, true)
  assert.deepEqual(mode.options.map(({ value }) => value).sort(), [...modes.choices].sort())
  assert.equal(mode.default, 'media_required')
})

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

test("n8n's own resolver keeps saved inputs and drops media hidden by Text only", () => {
  const fixture = actions.writes.find(({ action }) => action === 'create_draft')
  const { workspaceId, integrationId, caption, sourceRecordId } = fixture.input
  const base = { operation: fixture.action, workspaceId, integrationId, caption, sourceRecordId }
  const [mediaId] = fixture.input.mediaIds

  const saved = resolve(1, { ...base, requireMedia: true, mediaIds: mediaId })
  assert.deepEqual([saved.resolved.requireMedia, saved.resolved.mediaIds], [true, mediaId])
  assert.deepEqual(saved.issues, [])
  const savedText = resolve(1, base)
  assert.deepEqual([savedText.resolved.requireMedia, savedText.resolved.mediaIds], [false, ''])
  assert.equal(Object.hasOwn(savedText.resolved, 'mediaMode'), false)
  assert.deepEqual(savedText.issues, [])

  const added = resolve(2, base)
  assert.equal(added.resolved.mediaMode, 'media_required')
  assert.deepEqual(added.issues, ['mediaIds'])
  const text = resolve(2, { ...base, mediaMode: 'text_only', mediaIds: mediaId })
  assert.equal(Object.hasOwn(text.resolved, 'mediaIds'), false)
  assert.deepEqual(text.issues, [])
})

test('Additional Fields preserve the caption, media, platform options and retry key across node versions', async () => {
  const fixture = actions.writes.find(({ action }) => action === 'create_draft')
  const { workspaceId, integrationId, sourceRecordId, caption, mediaIds } = fixture.input
  const base = { operation: 'create_draft', workspaceId, integrationId, sourceRecordId, mediaIds: mediaIds.join(',') }
  const automationLabel = 'saved-calendar'
  const keys = []
  for (const typeVersion of [1, 2, 3]) {
    const fields = typeVersion === 3
      ? { additionalFields: { automationLabel, caption, publishTitle: 'Launch' } }
      : { automationLabel, caption, additionalFields: { publishTitle: 'Launch' } }
    const { resolved, issues } = resolve(typeVersion, { ...base, ...fields })
    assert.deepEqual(issues, [])
    assert.equal(Object.hasOwn(resolved, 'caption'), typeVersion < 3)
    const workflow = execution([resolved], () => fixture.response.body, { typeVersion, workflowId: '' })
    await workflow.run()
    const [request] = workflow.calls
    assert.deepEqual(request.body, {
      ...fixture.request.body,
      ...(typeVersion >= 2 ? { publishTitle: 'Launch' } : {})
    })
    keys.push(header(request, 'Idempotency-Key'))
  }
  assert.equal(new Set(keys).size, 1)
})

test('new steps keep text-only and media-required paths distinct', async () => {
  const fixture = actions.writes.find(({ action }) => action === 'create_draft')
  const { workspaceId, integrationId, sourceRecordId, caption } = fixture.input
  const base = { operation: 'create_draft', workspaceId, integrationId, sourceRecordId, additionalFields: { caption } }
  const blocked = resolve(3, base)
  assert.deepEqual(blocked.issues, ['mediaIds'])
  const missing = execution([blocked.resolved], undefined, { typeVersion: 3 })
  await assert.rejects(missing.run, /requires a ready/)
  assert.equal(missing.calls.length, 0)
  const text = resolve(3, { ...base, mediaMode: 'text_only' })
  assert.deepEqual(text.issues, [])
  const workflow = execution([text.resolved], () => fixture.response.body, { typeVersion: 3 })
  await workflow.run()
  assert.deepEqual(workflow.calls[0].body, { integrationId, intent: 'draft', captions: { canonical: caption } })
})

test('saved and new imports send the same folder and request identity', async () => {
  const { workspaceId, sourceRecordId, url, folderId } = require('./fixtures/media.json').input
  const fields = { automationLabel: 'archive', folderId }
  const keys = []
  for (const typeVersion of [1, 2, 3]) {
    const { resolved, issues } = resolve(typeVersion, {
      resource: 'media', operation: 'start_import', workspaceId, sourceRecordId, url,
      ...(typeVersion === 3 ? { additionalFields: fields } : fields)
    })
    assert.deepEqual(issues, [])
    const workflow = execution([resolved], () => ({ data: { id: folderId, status: 'queued' } }), { typeVersion, workflowId: '' })
    await workflow.run()
    assert.deepEqual(workflow.calls[0].body, { url, folderId })
    keys.push(header(workflow.calls[0], 'Idempotency-Key'))
  }
  assert.equal(new Set(keys).size, 1)
})
