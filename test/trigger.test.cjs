const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHmac, randomUUID } = require('node:crypto')
const { MaeveTrigger } = require('../dist/nodes/Maeve/MaeveTrigger.node.js')
const { cases } = require('./fixtures/events.json')
const trigger = new MaeveTrigger()
const methods = trigger.webhookMethods.default
function setup(event = cases.connection_expired) {
  const params = {
    workspaceId: event.workspaceId,
    event: event.type,
    allAccounts: event.data.integrationId === null,
    integrationId: event.data.integrationId
  }
  const state = {},
    workflow = { id: randomUUID(), name: 'Local example' },
    node = { id: randomUUID(), name: 'Trigger' },
    credentials = { apiKey: randomUUID() }
  const remote = new Map(),
    requests = []
  const ctx = {
    getNode: () => node,
    getWorkflow: () => workflow,
    getMode: () => 'trigger',
    getWorkflowStaticData: () => state,
    getCredentials: async () => credentials,
    getNodeParameter: name => params[name],
    getNodeWebhookUrl: () => 'https://local.example.test/' + node.id,
    helpers: {
      httpRequestWithAuthentication: async function (_, options) {
        requests.push(options)
        const { method, body, url } = options
        if (ctx.error) throw { response: { status: ctx.error, data: { error: { message: credentials.apiKey } } } }
        if (method === 'POST') {
          const old = [...remote.values()].find(x => x.url === body.url)
          if (old && old.signingSecret !== body.signingSecret)
            throw { response: { status: 409, data: { error: { code: 'webhook_signing_secret_changed' } } } }
          const row = old ?? {
            ...body,
            id: randomUUID(),
            workspaceId: params.workspaceId,
            status: 'active',
            integrationId: body.integrationId ?? null
          }
          remote.set(row.id, row)
          return { data: row }
        }
        const id = url.split('/').at(-1)
        if (!remote.has(id)) throw { response: { status: 404 } }
        if (method === 'DELETE') return remote.delete(id)
        return { data: remote.get(id) }
      }
    }
  }
  return { ctx, params, state, workflow, node, credentials, requests, remote }
}
test('retry, restart, rename, copy and delete preserve ownership without storing credentials or callbacks', async () => {
  const { ctx, state, remote, workflow, requests, credentials } = setup()
  assert.equal(await methods.checkExists.call(ctx), false)
  await methods.create.call(ctx)
  const saved = state.subscription.id
  workflow.name = 'Renamed'
  assert.equal(await methods.checkExists.call(ctx), true)
  assert.equal(remote.size, 1)
  assert.equal(state.subscription.id, saved)
  for (const sensitive of [credentials.apiKey, requests[0].body.signingSecret, requests[0].body.url])
    assert.ok(!JSON.stringify(state).includes(sensitive))
  const copy = { ...ctx, getWorkflow: () => ({ id: randomUUID() }) }
  assert.equal(await methods.checkExists.call(copy), false)
  await methods.delete.call(copy)
  assert.equal(remote.size, 1)
  ctx.error = 403
  await assert.rejects(methods.delete.call(ctx), /manager/)
  assert.equal(state.subscription.id, saved)
  delete ctx.error
  await methods.delete.call(ctx)
  assert.equal(remote.size, 0)
  assert.equal(state.subscription, undefined)
})
test('manual runs never reserve or clear a live slot, changed URLs need explicit cleanup', async () => {
  const { ctx, remote } = setup()
  await methods.create.call(ctx)
  const manual = { ...ctx, getMode: () => 'manual' }
  await assert.rejects(methods.checkExists.call(manual), /pinned/)
  await methods.delete.call(manual)
  assert.equal(remote.size, 1)
  ctx.getNodeWebhookUrl = () => 'https://changed.example.test/events'
  await assert.rejects(methods.checkExists.call(ctx), /address changed/)
  remote.clear()
  assert.equal(await methods.checkExists.call(ctx), false)
  ctx.getNodeWebhookUrl = () => 'http://localhost:5678'
  await assert.rejects(methods.create.call(ctx), /HTTPS/)
})
test('disabled, forbidden, rate limited, changed key and unknown outcomes do not create replacements', async () => {
  const { ctx, credentials, state, remote } = setup()
  await methods.create.call(ctx)
  const row = remote.get(state.subscription.id)
  row.status = 'disabled'
  await assert.rejects(methods.checkExists.call(ctx), /old connection/)
  row.status = 'active'
  for (const status of [401, 403, 429, 500]) {
    ctx.error = status
    await assert.rejects(methods.checkExists.call(ctx), e => !e.message.includes(credentials.apiKey))
  }
  delete ctx.error
  credentials.apiKey = randomUUID()
  await assert.rejects(methods.checkExists.call(ctx), /old webhook/)
  assert.equal(remote.size, 1)
  remote.clear()
  await methods.delete.call(ctx)
  assert.equal(state.subscription, undefined)
})
for (const [name, event] of Object.entries({
  ...cases,
  ...require('./fixtures/domain-events.json')
}))
  test('signed delivery and exact-byte verification for ' + name, async () => {
    const { ctx, requests, params } = setup(event)
    await methods.create.call(ctx)
    const raw = Buffer.from(JSON.stringify(event, null, 2))
    const timestamp = String(Math.floor(Date.now() / 1000))
    const secret = Buffer.from(requests[0].body.signingSecret.slice(6), 'base64')
    const sig = createHmac('sha256', secret)
      .update(event.id + '.' + timestamp + '.')
      .update(raw)
      .digest('base64')
    const headers = { 'webhook-id': event.id, 'webhook-timestamp': timestamp, 'webhook-signature': 'v1,old v1,' + sig }
    const req = { rawBody: raw }
    ctx.getRequestObject = () => req
    ctx.getHeaderData = () => headers
    ctx.getResponseObject = () => ({
      status(code) {
        assert.equal(code, 401)
        return { json() {} }
      }
    })
    const deliver = () => trigger.webhook.call(ctx)
    const reject = async () => assert.deepEqual(await deliver(), { noWebhookResponse: true })
    for (let i = 0; i < 2; i++) assert.deepEqual((await deliver()).workflowData, [[{ json: event }]])
    req.rawBody = Buffer.concat([raw, Buffer.from(' ')])
    await reject()
    req.rawBody = raw
    headers['webhook-timestamp'] = String(Number(timestamp) - 600)
    await reject()
    headers['webhook-timestamp'] = timestamp
    if (params.allAccounts) params.workspaceId = randomUUID()
    else params.integrationId = randomUUID()
    await reject()
  })
test('Maeve server signatures accept a UTF-8 payload and reject stale or out-of-scope deliveries', async () => {
  const { createHmac } = require('node:crypto')
  const event = structuredClone(cases.connection_expired)
  event.data.accountName = 'Café 🌿'
  const { ctx, requests } = setup(event)
  await methods.create.call(ctx)
  const key = Buffer.from(requests[0].body.signingSecret.slice(6), 'base64')
  async function deliver(message, age = 0) {
    const body = JSON.stringify(message)
    const stamp = String(Math.floor((Date.now() - age) / 1000))
    const digest = createHmac('sha256', key).update([message.id, stamp, body].join('.')).digest('base64')
    const headers = { 'webhook-id': message.id, 'webhook-timestamp': stamp, 'webhook-signature': 'v1,' + digest }
    ctx.getHeaderData = () => headers
    ctx.getRequestObject = () => ({ rawBody: Buffer.from(body) })
    ctx.getResponseObject = () => ({
      status(code) {
        assert.equal(code, 401)
        return { json() {} }
      }
    })
    return trigger.webhook.call(ctx)
  }
  assert.deepEqual((await deliver(event)).workflowData, [[{ json: event }]])
  const denied = { noWebhookResponse: true }
  assert.deepEqual(await deliver(event, 360000), denied)
  assert.deepEqual(await deliver({ ...event, workspaceId: randomUUID() }), denied)
  assert.deepEqual(await deliver({ ...event, type: 'post.published' }), denied)
  assert.deepEqual(await deliver({ ...event, data: { ...event.data, integrationId: randomUUID() } }), denied)
})

test('n8n requires the trigger scope and accepts both workspace and single-account choices', () => {
  const { NodeHelpers } = require('n8n-workflow')
  const { description } = trigger
  const { properties } = description
  assert.equal(properties.find(field => field.name === 'allAccounts').required, true)
  for (const allAccounts of [true, false]) {
    const params = { workspaceId: randomUUID(), event: 'post.failed', allAccounts, integrationId: randomUUID() }
    const node = { name: 'Trigger', type: 'maeveTrigger', typeVersion: 1, parameters: params, position: [0, 0] }
    node.parameters = NodeHelpers.getNodeParameters(properties, params, true, false, node, description)
    assert.equal(node.parameters.allAccounts, allAccounts)
    assert.equal(node.parameters.integrationId, allAccounts ? undefined : params.integrationId)
    const issues = NodeHelpers.getNodeParametersIssues(properties, node, description)
    assert.deepEqual(Object.keys(issues?.parameters ?? {}), [])
  }
})
