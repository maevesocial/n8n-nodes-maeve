const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { methods, request } = require('../dist/nodes/Maeve/shared.js')
const { MaeveApi } = require('../dist/credentials/MaeveApi.credentials.js')
const { Maeve } = require('../dist/nodes/Maeve/Maeve.node.js')
const { writes } = require('./fixtures/actions.json')

test('the credential test and dependent options stay on the fixed host and hide disconnected accounts', async () => {
  const id = randomUUID()
  const credential = new MaeveApi()
  assert.equal(credential.test.request.url, 'https://api.maevesocial.com/v1/workspaces')
  assert.equal(credential.properties[0].typeOptions.password, true)
  const ctx = {
    getCurrentNodeParameter: () => id,
    helpers: {
      httpRequestWithAuthentication: async function (name, options) {
        assert.equal(name, credential.name)
        assert.equal(options.disableFollowRedirect, true)
        if (options.url === credential.test.request.url) return { data: [{ id, name: 'Sample' }] }
        assert.equal(options.url, credential.test.request.url + '/' + id + '/integrations')
        return {
          data: [
            { id, platform: 'instagram', displayName: 'Sample', status: 'connected' },
            { id: randomUUID(), status: 'requires_reauth' }
          ]
        }
      }
    }
  }
  assert.deepEqual(await methods.loadOptions.getWorkspaces.call(ctx), [{ name: 'Sample', value: id }])
  assert.deepEqual(await methods.loadOptions.getAccounts.call(ctx), [{ name: 'Sample · instagram', value: id }])
})
test('a full workspace shows a safe next step even when the HTTP error is wrapped', async () => {
  const ctx = {
    helpers: {
      httpRequestWithAuthentication: async () => {
        throw {
          cause: { response: { status: 409, data: { error: { code: 'webhook_limit_reached', message: 'private' } } } }
        }
      }
    }
  }
  await assert.rejects(
    request(ctx, 'POST', '/workspaces'),
    e => e.status === 409 && e.message.includes('All webhook slots') && !e.message.includes('private')
  )
})
test('two simultaneous creates and a lost response converge on one draft', async () => {
  const fixture = writes.find(w => w.action === 'create_draft')
  const params = { ...fixture.input, operation: fixture.action, mediaIds: '' }
  const drafts = new Map()
  const ctx = {
    getNode: () => ({ id: params.stepId, name: 'Draft' }),
    getWorkflow: () => ({ id: params.workflowId }),
    getInputData: () => [{ json: {} }],
    continueOnFail: () => true,
    getNodeParameter: (key, index, fallback) => params[key] ?? fallback,
    helpers: {
      httpRequestWithAuthentication: async function (name, options) {
        const key = options.headers['Idempotency-Key']
        assert.ok(key)
        if (!drafts.has(key)) {
          drafts.set(key, randomUUID())
          throw new Error('Lost reply')
        }
        return { data: { id: drafts.get(key) } }
      }
    }
  }
  const run = async () => (await new Maeve().execute.call(ctx))[0][0].json
  const results = await Promise.all([run(), run()])
  assert.equal(results.filter(item => item.error).length, 1)
  assert.equal((await run()).id, results.find(item => item.id).id)
  assert.equal(drafts.size, 1)
})
