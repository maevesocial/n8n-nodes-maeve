import { UserError, NodeOperationError } from 'n8n-workflow'
import { createHash } from 'node:crypto'
import {
  NodeConnectionTypes,
  type IDataObject,
  type IExecuteFunctions,
  type INodeExecutionData,
  type INodeType,
  type INodeTypeDescription
} from 'n8n-workflow'
import { methods, request, selectors } from './shared'

const writeOperations = ['create_draft', 'schedule_post', 'publish_now']
const intents = {
  create_draft: 'draft',
  schedule_post: 'schedule',
  publish_now: 'publish_now'
} as const

const showForWrites = { show: { operation: writeOperations } }
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const scheduledTimePattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

function uuid(value: unknown, field: string): string {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!uuidPattern.test(id)) throw new UserError(`Choose a valid ${field}.`)
  return id
}

function scheduledTime(value: unknown): string {
  const timestamp = typeof value === 'string' ? value.trim() : ''
  const local = scheduledTimePattern.exec(timestamp)?.[1]
  if (local && Number.isFinite(Date.parse(timestamp))) {
    const date = new Date(`${local}Z`)
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === local) return timestamp
  }
  throw new UserError('Enter a real date and time with a timezone offset, such as 2030-07-01T19:00:00+10:00.')
}

function stableRecordId(value: unknown): string {
  const id =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isSafeInteger(value)
        ? String(value)
        : ''
  if (!id) throw new UserError('Enter a permanent record ID from your source, such as an order number.')
  return id
}

function idempotencyKey(
  execution: IExecuteFunctions,
  itemIndex: number,
  operation: string,
  workspaceId: string,
  integrationId: string
): string {
  const workflowId = execution.getWorkflow().id
  const nodeId = execution.getNode().id
  const labelInput = execution.getNodeParameter('automationLabel', itemIndex, '')
  if (typeof labelInput !== 'string') throw new UserError('Enter the automation label as plain text.')
  const label = labelInput.trim()
  if (!label && (!workflowId || !nodeId)) {
    throw new UserError('Save the workflow or enter a stable automation label before creating a post.')
  }
  const namespace = label ? ['label', label] : ['workflow', workflowId, nodeId]
  const recordId = stableRecordId(execution.getNodeParameter('sourceRecordId', itemIndex))
  const parts = [namespace, operation, workspaceId, integrationId, recordId]
  return `maeve-n8n-v1-${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`
}

function media(value: unknown): IDataObject[] {
  if (typeof value !== 'string') throw new UserError('Enter Media Room IDs separated by commas.')
  if (!value.trim()) return []
  const ids = value.split(',').map(id => uuid(id, 'Media Room ID'))
  if (new Set(ids).size !== ids.length) throw new UserError('Use each Media Room ID once.')
  return ids.map((mediaId, order) => ({ mediaId, order }))
}

async function runAction(this: IExecuteFunctions, itemIndex: number): Promise<IDataObject> {
  const operation = this.getNodeParameter('operation', itemIndex)
  const workspaceId = uuid(this.getNodeParameter('workspaceId', itemIndex), 'workspace ID')
  const path = `/workspaces/${workspaceId}/content`
  const imports = `/workspaces/${workspaceId}/media/import`
  if (operation === 'start_import') {
    const url = this.getNodeParameter('url', itemIndex)
    const folder = this.getNodeParameter('folderId', itemIndex, '')
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new UserError('Enter a public HTTPS URL.')
    const key = idempotencyKey(this, itemIndex, operation, workspaceId, '')
    const result = await request(
      this,
      'POST',
      imports,
      { url, ...(folder ? { folderId: uuid(folder, 'folder ID') } : {}) },
      { 'Idempotency-Key': key }
    )
    if (result.status === 'failed') throw new UserError('This import failed. Check the source and use a new record ID.')
    return { importId: uuid(result.id, 'import ID'), status: result.status, maeveMediaRequired: true }
  }
  if (operation === 'get_import') {
    const importId = uuid(this.getNodeParameter('importId', itemIndex), 'import ID')
    const result = await request(this, 'GET', imports + '/' + importId)
    if (result.status === 'failed') throw new UserError('The import failed. Check the source in Maeve.')
    if (result.status !== 'ready' || result.id !== importId)
      throw new UserError('Media is not ready. Wait and check this import again.')
    return { importId, status: 'ready', maeveMediaRequired: true, mediaId: uuid(result.mediaId, 'Media Room ID') }
  }
  if (operation === 'get_content') {
    const contentId = uuid(this.getNodeParameter('contentId', itemIndex), 'post ID')
    return request(this, 'GET', `${path}/${contentId}`)
  }
  if (typeof operation !== 'string' || !Object.hasOwn(intents, operation)) {
    throw new UserError('Choose an available Maeve action.')
  }

  const intent = intents[operation as keyof typeof intents]
  const integrationId = uuid(this.getNodeParameter('integrationId', itemIndex), 'connected account ID')
  const caption = this.getNodeParameter('caption', itemIndex, '')
  if (typeof caption !== 'string') throw new UserError('Enter post text as a string.')
  const contentMedia = media(this.getNodeParameter('mediaIds', itemIndex, ''))
  // A direct handoff from an import must also be safe when n8n continues after an error.
  const source = this.getInputData()[itemIndex].json
  if (
    source.maeveMediaRequired === true &&
    (source.status !== 'ready' || !contentMedia.some(item => item.mediaId === source.mediaId))
  ) {
    throw new UserError('Wait for Get Imported Media and map its Media Room ID before creating this post.')
  }
  if (!contentMedia.length && this.getNodeParameter('requireMedia', itemIndex, false))
    throw new UserError('This post requires a ready Media Room ID.')
  const body: IDataObject = { intent, integrationId, captions: { canonical: caption } }
  if (contentMedia.length) body.contentMedia = contentMedia
  if (intent === 'schedule') body.scheduledAt = scheduledTime(this.getNodeParameter('scheduledAt', itemIndex))

  const key = idempotencyKey(this, itemIndex, operation, workspaceId, integrationId)
  return request(this, 'POST', path, body, { 'Idempotency-Key': key })
}

export class Maeve implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Maeve Social',
    name: 'maeve',
    usableAsTool: true,
    subtitle: '={{$parameter["operation"].replaceAll("_", " ")}}',
    icon: { light: 'file:maeve.svg', dark: 'file:maeve-dark.svg' },
    group: ['transform'],
    version: [1, 1.1],
    description: 'Create drafts, schedule posts and get publishing results in Maeve',
    defaults: { name: 'Maeve Social' },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: 'maeveApi', required: true }],
    properties: [
      {
        displayName: 'Resource',
        name: 'resource',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { '@version': [1.1] } },
        default: 'post',
        options: [
          { name: 'Media Import', value: 'mediaImport' },
          { name: 'Post', value: 'post' }
        ]
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { '@version': [1.1], resource: ['post'] } },
        default: 'create_draft',
        options: [
          {
            name: 'Create Draft',
            value: 'create_draft',
            action: 'Create a draft',
            description: 'Save a draft for review in Maeve'
          },
          {
            name: 'Get Content',
            value: 'get_content',
            action: 'Get a post',
            description: 'Get current status, confirmed scheduling time and available links'
          },
          {
            name: 'Publish Now',
            value: 'publish_now',
            action: 'Queue a post for immediate publishing',
            description: 'Ask Maeve to publish now and return the post ID when accepted'
          },
          {
            name: 'Schedule Post',
            value: 'schedule_post',
            action: 'Schedule a new post',
            description: 'Create a new post with a scheduled publishing time'
          }
        ]
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { '@version': [1.1], resource: ['mediaImport'] } },
        default: 'start_import',
        options: [
          {
            name: 'Get Imported Media',
            value: 'get_import',
            action: 'Get imported media',
            description: 'Continue only when the import has a Media Room ID'
          },
          {
            name: 'Start Media Import',
            value: 'start_import',
            action: 'Start a media import',
            description: 'Copy a public HTTPS file into the Media Room'
          }
        ]
      },
      // Keep saved v1 workflows on the original flat operation selector.
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { '@version': [1] } },
        default: 'create_draft',
        options: [
          {
            name: 'Create Draft',
            value: 'create_draft',
            action: 'Create a draft',
            description: 'Save a draft for review in Maeve'
          },
          {
            name: 'Get Content',
            value: 'get_content',
            action: 'Get a post',
            description: 'Get current status, confirmed scheduling time and available links'
          },
          {
            name: 'Get Imported Media',
            value: 'get_import',
            action: 'Get imported media',
            description: 'Continue only when the import has a Media Room ID'
          },
          {
            name: 'Publish Now',
            value: 'publish_now',
            action: 'Queue a post for immediate publishing',
            description: 'Ask Maeve to publish now and return the post ID when accepted'
          },
          {
            name: 'Schedule Post',
            value: 'schedule_post',
            action: 'Schedule a new post',
            description: 'Create a new post with a scheduled publishing time'
          },
          {
            name: 'Start Media Import',
            value: 'start_import',
            action: 'Start a media import',
            description: 'Copy a public HTTPS file into the Media Room'
          }
        ]
      },
      ...selectors.map(selector =>
        selector.name === 'integrationId' ? { ...selector, displayOptions: showForWrites } : selector
      ),
      {
        displayName: 'Public HTTPS URL',
        name: 'url',
        type: 'string',
        typeOptions: { password: true },
        default: '',
        required: true,
        displayOptions: { show: { operation: ['start_import'] } }
      },
      {
        displayName: 'Folder ID',
        name: 'folderId',
        type: 'string',
        default: '',
        displayOptions: { show: { operation: ['start_import'] } }
      },
      {
        displayName: 'Import ID',
        name: 'importId',
        type: 'string',
        default: '',
        required: true,
        displayOptions: { show: { operation: ['get_import'] } }
      },
      {
        displayName: 'Require Media',
        name: 'requireMedia',
        type: 'boolean',
        default: false,
        displayOptions: showForWrites,
        description: 'Whether to stop if no Media Room ID is mapped. Enable for imported media.'
      },
      {
        displayName: 'Post ID',
        name: 'contentId',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { operation: ['get_content'] } },
        description: 'The post ID returned by Maeve'
      },
      {
        displayName: 'Post Text',
        name: 'caption',
        type: 'string',
        default: '',
        typeOptions: { rows: 4 },
        displayOptions: showForWrites,
        description: 'Text to include in the post'
      },
      {
        displayName: 'Media Room IDs',
        name: 'mediaIds',
        type: 'string',
        default: '',
        displayOptions: showForWrites,
        description: 'Existing Maeve Media Room IDs, separated by commas. Some accounts require media to publish.'
      },
      {
        displayName: 'Schedule At',
        name: 'scheduledAt',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { operation: ['schedule_post'] } },
        placeholder: '2030-07-01T19:00:00+10:00',
        description: 'ISO 8601 time with an explicit offset, or Z for UTC'
      },
      {
        displayName: 'Source Record ID',
        name: 'sourceRecordId',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { operation: [...writeOperations, 'start_import'] } },
        description: 'A permanent ID from the source. Reuse the same ID and inputs when retrying the same post.'
      },
      {
        displayName: 'Automation Label',
        name: 'automationLabel',
        type: 'string',
        noDataExpression: true,
        default: '',
        displayOptions: { show: { operation: [...writeOperations, 'start_import'] } },
        description: 'Optional permanent label for this step if the workflow is unsaved. Keep it unique and unchanged.'
      }
    ]
  }

  methods = methods

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData()
    const output: INodeExecutionData[] = []
    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      try {
        output.push({ json: await runAction.call(this, itemIndex), pairedItem: { item: itemIndex } })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Maeve could not complete this action.'
        if (!this.continueOnFail()) throw new NodeOperationError(this.getNode(), message, { itemIndex })
        const operation = this.getNodeParameter('operation', itemIndex)
        const importFailed = operation === 'start_import' || operation === 'get_import'
        output.push({
          json: { error: message, ...(importFailed && { maeveMediaRequired: true }) },
          pairedItem: { item: itemIndex }
        })
      }
    }
    return [output]
  }
}
