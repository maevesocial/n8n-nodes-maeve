import { UserError, NodeOperationError } from 'n8n-workflow'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  NodeConnectionTypes,
  type IHookFunctions,
  type INodeType,
  type INodeTypeDescription,
  type IWebhookFunctions,
  type IWebhookResponseData,
  type IDataObject
} from 'n8n-workflow'
import { MaeveError, methods, request, selectors, uuid } from './shared'

const eventOptions = [
  { name: 'Post Failed', value: 'post.failed' },
  { name: 'Post Published', value: 'post.published' },
  { name: 'Post Could Not Be Confirmed', value: 'post.outcome_unknown' },
  { name: 'Post Scheduled', value: 'post.scheduled' },
  { name: 'Post Rescheduled', value: 'post.rescheduled' },
  { name: 'Post Unscheduled', value: 'post.unscheduled' },
  { name: 'Draft Created', value: 'draft.created' },
  { name: 'Media Uploaded', value: 'media.uploaded' },
  { name: 'Account Disconnected', value: 'integration.disconnected' },
  { name: 'Message Received', value: 'inbox.message.received' },
  { name: 'Email Collected', value: 'automation.email_collected' }
]
const events = eventOptions.map(option => option.value)
const subjectFields: Record<string, string> = {
  'draft.created': 'postId',
  'media.uploaded': 'mediaId',
  'inbox.message.received': 'messageId',
  'automation.email_collected': 'collectionId',
  'integration.disconnected': 'integrationId'
}
type Context = IHookFunctions | IWebhookFunctions
function scope(ctx: Context) {
  const workspaceId = String(ctx.getNodeParameter('workspaceId'))
  const eventType = String(ctx.getNodeParameter('event'))
  const integrationId =
    eventType === 'media.uploaded' || ctx.getNodeParameter('allAccounts', true)
      ? null
      : String(ctx.getNodeParameter('integrationId'))
  if (!uuid.test(workspaceId) || !events.includes(eventType) || (integrationId !== null && !uuid.test(integrationId)))
    throw new UserError('Choose a workspace, event and connected account.')
  return { workspaceId, eventType, integrationId }
}
function owner(ctx: Context) {
  const workflow = ctx.getWorkflow().id,
    node = ctx.getNode().id
  if (!workflow || !node) throw new UserError('Save your workflow before connecting Maeve.')
  return JSON.stringify([workflow, node])
}
async function key(ctx: Context) {
  const { apiKey } = await ctx.getCredentials('maeveApi')
  if (typeof apiKey !== 'string' || !apiKey) throw new UserError('Reconnect your Maeve credential.')
  return createHmac('sha256', apiKey)
    .update(JSON.stringify(['maeve-n8n-webhook-v1', owner(ctx), scope(ctx)]))
    .digest()
}
const path = (workspace: string) => '/workspaces/' + workspace + '/webhook-subscriptions'
function active(row: IDataObject, ctx: IHookFunctions) {
  const { workspaceId, eventType, integrationId } = scope(ctx)
  if (
    row.source !== 'n8n' ||
    row.workspaceId !== workspaceId ||
    row.eventType !== eventType ||
    row.integrationId !== integrationId ||
    row.status !== 'active' ||
    !uuid.test(String(row.id))
  ) {
    throw new UserError(
      'Check the trigger in Maeve Settings → Webhooks. Remove the old connection before reconnecting.'
    )
  }
}
function callback(ctx: IHookFunctions) {
  if (ctx.getMode() === 'manual')
    throw new UserError('Use pinned example data to test. Publish the workflow to receive Maeve events.')
  const url = ctx.getNodeWebhookUrl('default')
  if (!url || !/^https:\/\//i.test(url))
    throw new UserError('Set the public n8n webhook URL to HTTPS on port 443, then publish again.')
  if (!URL.canParse(url)) throw new UserError('Check the public HTTPS address for n8n.')
  const parsed = new URL(url)
  if (
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  )
    throw new UserError('Use a public HTTPS address on port 443 for n8n.')
  return { url, hash: createHash('sha256').update(url).digest('hex') }
}
async function register(ctx: IHookFunctions) {
  const { workspaceId, eventType, integrationId } = scope(ctx)
  const { url, hash } = callback(ctx)
  const signingSecret = 'whsec_' + (await key(ctx)).toString('base64')
  const row = await request(ctx, 'POST', path(workspaceId), {
    name: 'n8n · ' + ctx.getWorkflow().name?.slice(0, 220) + ' · ' + eventType,
    url,
    source: 'n8n',
    eventType,
    ...(integrationId ? { integrationId } : {}),
    signingSecret
  })
  active(row, ctx)
  ctx.getWorkflowStaticData('node').subscription = { id: row.id, workspaceId, owner: owner(ctx), hash }
  return true
}
function saved(ctx: IHookFunctions) {
  const row = ctx.getWorkflowStaticData('node').subscription as IDataObject | undefined
  if (!row || row.owner !== owner(ctx)) return
  if (
    typeof row.id !== 'string' ||
    !uuid.test(row.id) ||
    typeof row.workspaceId !== 'string' ||
    !uuid.test(row.workspaceId)
  )
    throw new UserError('Check the saved connection in Maeve before reconnecting.')
  return { id: row.id, workspaceId: row.workspaceId, hash: row.hash }
}
const missing = (err: unknown) => err instanceof MaeveError && err.status === 404

export class MaeveTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Maeve Trigger',
    name: 'maeveTrigger',
    subtitle: '={{$parameter["event"]}}',
    icon: { light: 'file:maeve.svg', dark: 'file:maeve-dark.svg' },
    group: ['trigger'],
    version: 1,
    description: 'Start a workflow when a post fails, publishes or needs confirmation',
    defaults: { name: 'Maeve Trigger' },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: 'maeveApi', required: true }],
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'events' }],
    properties: [
      selectors[0],
      {
        displayName: 'Event',
        name: 'event',
        type: 'options',
        default: 'post.failed',
        options: eventOptions
      },
      {
        displayName: 'All Accounts',
        name: 'allAccounts',
        required: true,
        displayOptions: { hide: { event: ['media.uploaded'] } },
        type: 'boolean',
        default: true,
        description: 'Whether to listen to all connected accounts in the workspace'
      },
      { ...selectors[1], displayOptions: { show: { allAccounts: [false] }, hide: { event: ['media.uploaded'] } } },
      {
        displayName: 'Use pinned example data for testing. Publish to start listening for real events.',
        name: 'testing',
        type: 'notice',
        default: ''
      }
    ]
  }
  methods = methods
  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions) {
        const { hash } = callback(this)
        const row = saved(this)
        if (!row) return false
        let current
        try {
          current = await request(this, 'GET', path(row.workspaceId) + '/' + row.id)
        } catch (err) {
          if (!missing(err))
            throw new NodeOperationError(
              this.getNode(),
              err instanceof MaeveError ? err.message : 'Check your Maeve connection.'
            )
          delete this.getWorkflowStaticData('node').subscription
          return false
        }
        if (row.hash !== hash)
          throw new UserError(
            'The n8n address changed. Remove the previous webhook in Maeve and reconnect the trigger.'
          )
        active(current, this)
        if (current.id !== row.id) throw new UserError('Check the saved connection in Maeve.')
        return register(this)
      },
      async create(this: IHookFunctions) {
        return register(this)
      },
      async delete(this: IHookFunctions) {
        if (this.getMode() === 'manual') return true
        const row = saved(this)
        if (!row) return true
        try {
          await request(this, 'DELETE', path(row.workspaceId) + '/' + row.id)
        } catch (err) {
          if (!missing(err))
            throw new NodeOperationError(
              this.getNode(),
              err instanceof MaeveError ? err.message : 'Check your Maeve connection.'
            )
        }
        delete this.getWorkflowStaticData('node').subscription
        return true
      }
    }
  }
  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const reject = () => {
      this.getResponseObject().status(401).json({ error: 'Invalid Maeve event' })
      return { noWebhookResponse: true }
    }
    const headers = this.getHeaderData(),
      id = headers['webhook-id'],
      timestamp = headers['webhook-timestamp'],
      signatures = headers['webhook-signature']
    if (
      typeof id !== 'string' ||
      !uuid.test(id) ||
      typeof timestamp !== 'string' ||
      !/^\d+$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      typeof signatures !== 'string'
    )
      return reject()
    const raw = (this.getRequestObject() as { rawBody?: Buffer }).rawBody
    if (!Buffer.isBuffer(raw)) return reject()
    const expected = createHmac('sha256', await key(this))
      .update(id + '.' + timestamp + '.')
      .update(raw)
      .digest()
    if (
      !signatures.split(' ').some(value => {
        if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(value)) return false
        const bytes = Buffer.from(value.slice(3), 'base64')
        return bytes.length === expected.length && timingSafeEqual(expected, bytes)
      })
    )
      return reject()
    let event
    try {
      event = JSON.parse(raw.toString('utf8'))
    } catch {
      return reject()
    }
    const { workspaceId, eventType, integrationId } = scope(this)
    if (
      event?.id !== id ||
      event.version !== 1 ||
      event.type !== eventType ||
      event.workspaceId !== workspaceId ||
      !uuid.test(event.data?.[subjectFields[eventType] ?? 'contentId']) ||
      (!(event.data.integrationId === null && ['media.uploaded', 'draft.created'].includes(eventType)) &&
        !uuid.test(event.data.integrationId)) ||
      (integrationId && event.data.integrationId !== integrationId)
    )
      return reject()
    return { workflowData: [[{ json: event }]], webhookResponse: { accepted: true } }
  }
}
