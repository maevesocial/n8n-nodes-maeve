import {
  NodeConnectionTypes,
  NodeOperationError,
  UserError,
  type IDataObject,
  type IExecuteFunctions,
  type INodeExecutionData,
  type INodeProperties,
  type INodeType,
  type INodeTypeDescription
} from 'n8n-workflow'
import { accountIds, createForAccounts } from './accounts'
import { chosenMedia, optionalInput, idempotencyKey, platformFields, scheduledTime, uuid } from './inputs'
import { addToQueue, cancelPost, listPosts, reschedulePost, updatePost } from './posts'
import { methods, request, selectors } from './shared'
import { uploadFile } from './upload'

const writeOperations = ['create_draft', 'schedule_post', 'publish_now']
const mediaOperations = ['start_import', 'get_import', 'upload_file']
const recordOperations = [...writeOperations, 'start_import', 'upload_file']
const intents = {
  create_draft: 'draft',
  schedule_post: 'schedule',
  publish_now: 'publish_now'
} as const
const postActions = {
  list_posts: listPosts,
  reschedule_post: reschedulePost,
  cancel_post: cancelPost,
  add_to_queue: addToQueue,
  update_post: updatePost
} as const

// Version 2 groups the actions by resource and makes each new step choose between text and media. Saved version 1
// steps keep their fields and behavior. The operations keep their names, so a step means the same in both.
const showForSavedWrites = { show: { '@version': [1], operation: writeOperations } }
const showForNewWrites = { show: { '@version': [2, 3], operation: writeOperations } }
const oneAccount = { show: { ...showForNewWrites.show, accountMode: ['one'] } }
const severalAccounts = { show: { ...showForNewWrites.show, accountMode: ['several'] } }

const [workspaceSelector, accountSelector] = selectors

const automationLabelField: INodeProperties = {
  displayName: 'Automation Label',
  name: 'automationLabel',
  type: 'string',
  noDataExpression: true,
  default: '',
  description: 'Optional permanent label for this step if the workflow is unsaved. Keep it unique and unchanged.'
}
const folderIdField: INodeProperties = {
  displayName: 'Folder ID',
  name: 'folderId',
  type: 'string',
  default: ''
}
const captionField: INodeProperties = {
  displayName: 'Post Text',
  name: 'caption',
  type: 'string',
  default: '',
  typeOptions: { rows: 4 },
  description: 'Text to include in the post'
}

// n8n resolves saved parameters against the field list for their original node version.
// Keep the old paths editable so upgrading the package preserves media and retry identity.
const savedStepFields: INodeProperties[] = [
  { ...captionField, displayOptions: { show: { '@version': [1, 2], operation: writeOperations } } },
  { ...automationLabelField, displayOptions: { show: { '@version': [1, 2], operation: recordOperations } } },
  { ...folderIdField, displayOptions: { show: { '@version': [1, 2], operation: ['start_import', 'upload_file'] } } },
  {
    displayName: 'Require Media',
    name: 'requireMedia',
    type: 'boolean',
    default: false,
    displayOptions: showForSavedWrites,
    description: 'Whether to stop if no Media Room ID is mapped. Enable for imported media.'
  },
  {
    displayName: 'Media Room IDs',
    name: 'mediaIds',
    type: 'string',
    default: '',
    displayOptions: showForSavedWrites,
    description: 'Existing Maeve Media Room IDs, separated by commas. Some accounts require media to publish.'
  }
]

const postFields: INodeProperties[] = [
  { displayName: 'First Comment', name: 'firstComment', type: 'string', default: '' },
  {
    displayName: 'Platform Settings',
    name: 'settings',
    type: 'json',
    default: '{}',
    description:
      'Settings for one platform as a JSON object, such as a Pinterest board. Get Account Requirements lists the fields an account takes.'
  },
  {
    displayName: 'Post Type',
    name: 'postType',
    type: 'options',
    default: 'post',
    options: [
      { name: 'Post', value: 'post' },
      { name: 'Reel', value: 'reel' },
      { name: 'Story', value: 'story' }
    ]
  },
  {
    displayName: 'Title',
    name: 'publishTitle',
    type: 'string',
    default: '',
    description: 'Published title, for platforms that use one, such as YouTube and Pinterest'
  }
]

async function runAction(this: IExecuteFunctions, itemIndex: number): Promise<IDataObject | IDataObject[]> {
  const operation = this.getNodeParameter('operation', itemIndex)
  const workspaceId = uuid(this.getNodeParameter('workspaceId', itemIndex), 'workspace ID')
  const workspace = `/workspaces/${workspaceId}`
  const path = `${workspace}/content`
  const imports = `${workspace}/media/import`
  if (operation === 'start_import') {
    const url = this.getNodeParameter('url', itemIndex)
    const folder = optionalInput(this, itemIndex, 'folderId')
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
  if (operation === 'upload_file') return uploadFile(this, itemIndex, workspaceId)
  if (operation === 'get_content' || operation === 'get_post_analytics') {
    const contentId = uuid(this.getNodeParameter('contentId', itemIndex), 'post ID')
    if (operation === 'get_content') return request(this, 'GET', `${path}/${contentId}`)
    return request(this, 'GET', `${workspace}/analytics/posts/${contentId}`, undefined, undefined, {
      emptyResult: { contentId, status: 'no_results_yet' }
    })
  }
  if (operation === 'get_requirements' || operation === 'get_platform_options') {
    const account = `${workspace}/integrations/${uuid(this.getNodeParameter('integrationId', itemIndex), 'connected account ID')}`
    if (operation === 'get_requirements') return request(this, 'GET', `${account}/capabilities`)
    const option = this.getNodeParameter('optionKey', itemIndex)
    if (typeof option !== 'string' || !/^[a-z\d-]+$/i.test(option)) throw new UserError('Choose a platform option.')
    const input = this.getNodeParameter('optionInput', itemIndex, {}) as IDataObject
    return request(this, 'POST', `${account}/options/${option}`, input)
  }
  if (typeof operation === 'string' && Object.hasOwn(postActions, operation))
    return postActions[operation as keyof typeof postActions](this, itemIndex, workspace)
  if (typeof operation !== 'string' || !Object.hasOwn(intents, operation)) {
    throw new UserError('Choose an available Maeve action.')
  }

  const intent = intents[operation as keyof typeof intents]
  const version = this.getNode().typeVersion
  const several = version >= 2 && this.getNodeParameter('accountMode', itemIndex, 'one') === 'several'
  const ids = several
    ? accountIds(this.getNodeParameter('integrationIds', itemIndex, []))
    : [uuid(this.getNodeParameter('integrationId', itemIndex), 'connected account ID')]
  const caption = optionalInput(this, itemIndex, 'caption')
  if (typeof caption !== 'string') throw new UserError('Enter post text as a string.')
  const contentMedia = chosenMedia(this, itemIndex, this.getInputData()[itemIndex].json)
  const body: IDataObject = { intent, captions: { canonical: caption } }
  if (contentMedia.length) body.contentMedia = contentMedia
  if (intent === 'schedule') body.scheduledAt = scheduledTime(this.getNodeParameter('scheduledAt', itemIndex))
  if (version >= 2)
    Object.assign(body, platformFields(this.getNodeParameter('additionalFields', itemIndex, {}) as IDataObject))
  if (several) return createForAccounts(this, itemIndex, { operation, workspaceId, body, ids })

  const [integrationId] = ids
  const key = idempotencyKey(this, itemIndex, operation, workspaceId, integrationId)
  return request(this, 'POST', path, { ...body, integrationId }, { 'Idempotency-Key': key })
}

export class Maeve implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Maeve Social',
    name: 'maeve',
    usableAsTool: true,
    subtitle: '={{$parameter["operation"].replaceAll("_", " ")}}',
    icon: { light: 'file:maeve.svg', dark: 'file:maeve-dark.svg' },
    group: ['transform'],
    version: [1, 2, 3],
    defaultVersion: 3,
    description: 'Create, schedule and queue posts, upload media and get publishing results in Maeve',
    defaults: { name: 'Maeve Social' },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: 'maeveApi', required: true }],
    properties: [
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        default: 'create_draft',
        displayOptions: { show: { '@version': [1] } },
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
            name: 'Schedule',
            value: 'schedule_post',
            action: 'Schedule a new post',
            description: 'Create a new post with a scheduled publishing time'
          },
          {
            name: 'Start Import',
            value: 'start_import',
            action: 'Start a media import',
            description: 'Copy a public HTTPS file into the Media Room'
          }
        ]
      },
      {
        displayName: 'Resource',
        name: 'resource',
        type: 'options',
        noDataExpression: true,
        default: 'post',
        displayOptions: { show: { '@version': [2, 3] } },
        options: [
          { name: 'Account', value: 'account' },
          { name: 'Media', value: 'media' },
          { name: 'Post', value: 'post' }
        ]
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        default: 'create_draft',
        displayOptions: { show: { '@version': [2, 3], resource: ['post'] } },
        options: [
          {
            name: 'Add to Queue',
            value: 'add_to_queue',
            action: 'Add a draft to the queue',
            description: "Give a draft a time slot from its account's queue"
          },
          {
            name: 'Cancel Schedule',
            value: 'cancel_post',
            action: 'Return a scheduled post to drafts',
            description: 'Stop a post from going out and keep it as a draft. Nothing on the network changes.'
          },
          {
            name: 'Create Draft',
            value: 'create_draft',
            action: 'Create a draft',
            description: 'Save a draft for review in Maeve'
          },
          {
            name: 'Get',
            value: 'get_content',
            action: 'Get a post',
            description: 'Get current status, confirmed scheduling time and available links'
          },
          {
            name: 'Get Analytics',
            value: 'get_post_analytics',
            action: 'Get analytics for a post',
            description: 'Get the latest stored results of a published post'
          },
          {
            name: 'List',
            value: 'list_posts',
            action: 'List posts',
            description: 'List posts by status, account and date'
          },
          {
            name: 'Publish Now',
            value: 'publish_now',
            action: 'Queue a post for immediate publishing',
            description: 'Ask Maeve to publish now and return the post ID when accepted'
          },
          {
            name: 'Reschedule',
            value: 'reschedule_post',
            action: 'Change the time of a scheduled post',
            description: 'Move a post that is already scheduled to another time'
          },
          {
            name: 'Schedule',
            value: 'schedule_post',
            action: 'Schedule a new post',
            description: 'Create a new post with a scheduled publishing time'
          },
          {
            name: 'Update',
            value: 'update_post',
            action: 'Update a draft or scheduled post',
            description: 'Change the text, media or platform settings of a post that has not gone out'
          }
        ]
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        default: 'upload_file',
        displayOptions: { show: { '@version': [2, 3], resource: ['media'] } },
        options: [
          {
            name: 'Get Import',
            value: 'get_import',
            action: 'Get imported media',
            description: 'Continue only when the import has a Media Room ID'
          },
          {
            name: 'Start Import',
            value: 'start_import',
            action: 'Start a media import',
            description: 'Copy a public HTTPS file into the Media Room'
          },
          {
            name: 'Upload File',
            value: 'upload_file',
            action: 'Upload a file from an earlier step',
            description: 'Send a file from an earlier step to the Media Room'
          }
        ]
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        default: 'get_requirements',
        displayOptions: { show: { '@version': [2, 3], resource: ['account'] } },
        options: [
          {
            name: 'Get Platform Options',
            value: 'get_platform_options',
            action: 'Get platform options for an account',
            description: 'List choices the platform offers, such as Pinterest boards'
          },
          {
            name: 'Get Requirements',
            value: 'get_requirements',
            action: 'Get publishing requirements for an account',
            description: 'Get the post types, media limits and settings an account accepts'
          }
        ]
      },
      workspaceSelector,
      ...savedStepFields,
      { ...accountSelector, displayOptions: showForSavedWrites },
      {
        displayName: 'Post To',
        name: 'accountMode',
        type: 'options',
        required: true,
        default: 'one',
        displayOptions: showForNewWrites,
        options: [
          { name: 'One Account', value: 'one', description: 'Create one post and return it' },
          {
            name: 'Several Accounts',
            value: 'several',
            description: 'Create one post for each account and return a result for each'
          }
        ]
      },
      { ...accountSelector, displayOptions: oneAccount },
      {
        ...accountSelector,
        displayOptions: { show: { '@version': [2, 3], operation: ['get_requirements', 'get_platform_options'] } }
      },
      {
        displayName: 'Connected Account Names or IDs',
        name: 'integrationIds',
        type: 'multiOptions',
        default: [],
        required: true,
        typeOptions: accountSelector.typeOptions,
        displayOptions: severalAccounts,
        description:
          'Up to 25 accounts. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.'
      },
      {
        displayName: 'Platform Option Name or ID',
        name: 'optionKey',
        type: 'options',
        default: '',
        required: true,
        typeOptions: { loadOptionsMethod: 'getPlatformOptions', loadOptionsDependsOn: ['integrationId'] },
        displayOptions: { show: { operation: ['get_platform_options'] } },
        description:
          'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>'
      },
      {
        displayName: 'Additional Fields',
        name: 'optionInput',
        type: 'collection',
        placeholder: 'Add Field',
        default: {},
        displayOptions: { show: { operation: ['get_platform_options'] } },
        description: 'Input some options need. Get Requirements lists it for each option.',
        options: [
          { displayName: 'Catalog ID', name: 'catalogId', type: 'string', default: '' },
          { displayName: 'Country Code', name: 'countryCode', type: 'string', default: '' },
          { displayName: 'Genre', name: 'genre', type: 'string', default: '' },
          { displayName: 'Region Code', name: 'regionCode', type: 'string', default: '' },
          { displayName: 'Search Query', name: 'query', type: 'string', default: '' }
        ]
      },
      {
        displayName: 'Input File Field',
        name: 'binaryPropertyName',
        type: 'string',
        required: true,
        default: 'data',
        displayOptions: { show: { operation: ['upload_file'] } },
        description: 'Name of the binary field that holds the file from the earlier step'
      },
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
        displayName: 'Import ID',
        name: 'importId',
        type: 'string',
        default: '',
        required: true,
        displayOptions: { show: { operation: ['get_import'] } }
      },
      {
        displayName: 'Post ID',
        name: 'contentId',
        type: 'string',
        required: true,
        default: '',
        displayOptions: {
          show: {
            operation: [
              'get_content',
              'get_post_analytics',
              'add_to_queue',
              'cancel_post',
              'reschedule_post',
              'update_post'
            ]
          }
        },
        description: 'The post ID returned by Maeve'
      },
      {
        displayName: 'Media',
        name: 'mediaMode',
        type: 'options',
        required: true,
        // An unmapped new step stops, so posting text alone is always a choice.
        default: 'media_required',
        displayOptions: showForNewWrites,
        description: 'Whether this step posts text alone or must have media. Some accounts require media to publish.',
        options: [
          {
            name: 'Media Required',
            value: 'media_required',
            description: 'Stop before creating a post if any mapped media is missing'
          },
          {
            name: 'Text Only',
            value: 'text_only',
            description: 'Create the post without media'
          }
        ]
      },
      {
        displayName: 'Media Room IDs',
        name: 'mediaIds',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { ...showForNewWrites.show, mediaMode: ['media_required'] } },
        description: 'Ready Maeve Media Room IDs, separated by commas and in display order'
      },
      {
        displayName: 'Schedule At',
        name: 'scheduledAt',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { operation: ['schedule_post', 'reschedule_post'] } },
        placeholder: '2030-07-01T19:00:00+10:00',
        description: 'ISO 8601 time with an explicit offset, or Z for UTC'
      },
      {
        displayName: 'Source Record ID',
        name: 'sourceRecordId',
        type: 'string',
        required: true,
        default: '',
        displayOptions: { show: { operation: recordOperations } },
        description: 'A permanent ID from the source. Reuse the same ID and inputs when retrying the same post.'
      },
      {
        displayName: 'Additional Fields',
        name: 'additionalFields',
        type: 'collection',
        placeholder: 'Add Field',
        default: {},
        displayOptions: { show: { '@version': [2], operation: writeOperations } },
        options: postFields
      },
      {
        displayName: 'Additional Fields',
        name: 'additionalFields',
        type: 'collection',
        placeholder: 'Add Field',
        default: {},
        displayOptions: { show: { '@version': [3], operation: writeOperations } },
        options: [automationLabelField, ...postFields, captionField]
      },
      {
        displayName: 'Additional Fields',
        name: 'additionalFields',
        type: 'collection',
        placeholder: 'Add Field',
        default: {},
        displayOptions: { show: { '@version': [3], operation: ['start_import', 'upload_file'] } },
        options: [automationLabelField, folderIdField]
      },
      {
        displayName: 'Options',
        name: 'timeOptions',
        type: 'collection',
        placeholder: 'Add Option',
        default: {},
        displayOptions: { show: { operation: ['reschedule_post'] } },
        options: [
          {
            displayName: 'Expected Current Time',
            name: 'expectedScheduledAt',
            type: 'string',
            default: '',
            placeholder: '2030-07-01T19:00:00+10:00',
            description: 'Stop without changing anything if the post is no longer scheduled for this time'
          }
        ]
      },
      {
        displayName: 'Position',
        name: 'queuePosition',
        type: 'options',
        required: true,
        default: 'next_open_slot',
        displayOptions: { show: { operation: ['add_to_queue'] } },
        options: [
          { name: 'Next Open Slot', value: 'next_open_slot', description: 'Take the next free time slot' },
          { name: 'Post Next', value: 'post_next', description: 'Go before the queued posts, which move back' }
        ]
      },
      {
        displayName: 'Return All',
        name: 'returnAll',
        type: 'boolean',
        default: false,
        displayOptions: { show: { operation: ['list_posts'] } },
        description: 'Whether to return all results or only up to a given limit'
      },
      {
        displayName: 'Limit',
        name: 'limit',
        type: 'number',
        typeOptions: { minValue: 1 },
        default: 50,
        displayOptions: { show: { operation: ['list_posts'], returnAll: [false] } },
        description: 'Max number of results to return'
      },
      {
        displayName: 'Filters',
        name: 'filters',
        type: 'collection',
        placeholder: 'Add Filter',
        default: {},
        displayOptions: { show: { operation: ['list_posts'] } },
        options: [
          {
            displayName: 'Connected Account Name or ID',
            name: 'integrationId',
            type: 'options',
            default: '',
            typeOptions: accountSelector.typeOptions,
            description: accountSelector.description
          },
          {
            displayName: 'Direction',
            name: 'sortDirection',
            type: 'options',
            default: 'desc',
            options: [
              { name: 'Newest First', value: 'desc' },
              { name: 'Oldest First', value: 'asc' }
            ]
          },
          {
            displayName: 'Sort By',
            name: 'sortBy',
            type: 'options',
            default: 'createdAt',
            options: [
              { name: 'Created', value: 'createdAt' },
              { name: 'Scheduled', value: 'scheduledAt' },
              { name: 'Updated', value: 'updatedAt' }
            ]
          },
          {
            displayName: 'Status',
            name: 'status',
            type: 'options',
            default: 'scheduled',
            options: [
              { name: 'Draft', value: 'draft' },
              { name: 'Failed', value: 'failed' },
              { name: 'Published', value: 'sent' },
              { name: 'Scheduled', value: 'scheduled' }
            ]
          }
        ]
      },
      {
        displayName: 'Update Fields',
        name: 'updateFields',
        type: 'collection',
        placeholder: 'Add Field',
        default: {},
        displayOptions: { show: { operation: ['update_post'] } },
        description: 'Only the fields you add are changed',
        options: [
          ...postFields,
          {
            displayName: 'Media Room IDs',
            name: 'mediaIds',
            type: 'string',
            default: '',
            description:
              'Replaces all media on the post. Ready Media Room IDs, separated by commas and in display order.'
          },
          {
            displayName: 'Post Text',
            name: 'caption',
            type: 'string',
            default: '',
            typeOptions: { rows: 4 },
            description: 'Replaces the text on this account only'
          }
        ]
      }
    ]
  }

  methods = methods

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData()
    const output: INodeExecutionData[] = []
    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      try {
        const result = await runAction.call(this, itemIndex)
        for (const json of Array.isArray(result) ? result : [result])
          output.push({ json, pairedItem: { item: itemIndex } })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Maeve could not complete this action.'
        if (!this.continueOnFail())
          throw error instanceof NodeOperationError
            ? error
            : new NodeOperationError(this.getNode(), message, { itemIndex })
        const mediaFailed = mediaOperations.includes(this.getNodeParameter('operation', itemIndex) as string)
        output.push({
          json: { error: message, ...(mediaFailed && { maeveMediaRequired: true }) },
          pairedItem: { item: itemIndex }
        })
      }
    }
    return [output]
  }
}
