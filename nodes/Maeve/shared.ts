import type {
  IDataObject,
  IExecuteFunctions,
  IHookFunctions,
  ILoadOptionsFunctions,
  INodeProperties,
  INodePropertyOptions
} from 'n8n-workflow'

export const apiBase = 'https://api.maevesocial.com/v1'
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

export class MaeveError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

function safeError(error: unknown) {
  type Failure = {
    response?: { status?: number; data?: { error?: { code?: string; details?: { retryAfterSeconds?: number } } } }
    statusCode?: number
    httpCode?: string
  }
  const outer = error as Failure & { cause?: Failure }
  const e = outer?.cause?.response ? outer.cause : outer
  const status = Number(e?.response?.status ?? e?.statusCode ?? outer?.httpCode ?? 0)
  const cause = e?.response?.data?.error
  const messages: Record<string, string> = {
    IDEMPOTENCY_CONFLICT: 'This record ID was already used with different content. Check the original post in Maeve.',
    IDEMPOTENCY_IN_PROGRESS: 'Maeve is still saving this post. Wait before trying again with the same record ID.',
    IDEMPOTENCY_RESULT_DELETED: 'The original post was deleted. Check Maeve before creating a replacement.',
    REVIEW_REQUIRED: 'Submit the post for approval in Maeve before scheduling or publishing.',
    webhook_limit_reached: 'All 10 webhook slots are in use. Remove an unused webhook in Maeve.',
    webhook_signing_secret_changed: 'Remove the old webhook in Maeve, then reconnect the trigger with this key.',
    webhook_link_unavailable: 'This callback is already in use. Reconnect the trigger in n8n.',
    webhook_subscription_changed:
      'This trigger has different settings in Maeve. Remove the old registration before reconnecting.'
  }
  const defaults: Record<number, string> = {
    400: 'Check the fields and required media for this account.',
    401: 'Reconnect Maeve using a valid API key.',
    402: 'Check your workspace plan and usage limits in Maeve.',
    403: 'Ask a manager to check the workspace, account and permissions for this connection.',
    404: 'This item is unavailable. Check the workspace and account in Maeve.',
    409: 'This request conflicts with existing settings. Check Maeve before retrying.',
    422: 'Check the post format, account and scheduled time in Maeve.',
    429: 'Maeve is receiving too many requests. Wait before trying again with the same record ID.'
  }
  const code = cause?.code
  const message = code && Object.hasOwn(messages, code) ? messages[code] : defaults[status]
  return new MaeveError(
    status,
    message ?? 'Maeve could not confirm this request. Check Maeve before retrying with the same record ID.'
  )
}

type Context = IExecuteFunctions | ILoadOptionsFunctions | IHookFunctions
export async function request(
  ctx: Context,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: IDataObject,
  headers?: Record<string, string>
): Promise<IDataObject> {
  try {
    const response = await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'maeveApi', {
      url: apiBase + path,
      method,
      body,
      headers,
      json: true,
      timeout: 15000,
      disableFollowRedirect: true
    })
    if (method === 'DELETE') return {}
    if (!response?.data || typeof response.data !== 'object') throw new Error()
    return response.data
  } catch (error) {
    throw safeError(error)
  }
}

export const selectors: INodeProperties[] = [
  {
    displayName: 'Workspace Name or ID',
    name: 'workspaceId',
    type: 'options',
    default: '',
    required: true,
    typeOptions: { loadOptionsMethod: 'getWorkspaces' },
    description:
      'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>'
  },
  {
    displayName: 'Connected Account Name or ID',
    name: 'integrationId',
    type: 'options',
    default: '',
    required: true,
    typeOptions: { loadOptionsMethod: 'getAccounts', loadOptionsDependsOn: ['workspaceId'] },
    description:
      'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>'
  }
]
export const methods = {
  loadOptions: {
    async getWorkspaces(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
      const rows = await request(this, 'GET', '/workspaces')
      if (!Array.isArray(rows) || !rows.length)
        throw new Error('No workspaces are available to this key. Check its workspace access in Maeve.')
      return rows.map(row => ({ name: row.name, value: row.id }))
    },
    async getAccounts(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
      const id = String(this.getCurrentNodeParameter('workspaceId'))
      if (!uuid.test(id)) return []
      const rows = await request(this, 'GET', '/workspaces/' + id + '/integrations')
      if (!Array.isArray(rows)) throw new Error('Could not read connected accounts.')
      const eligible = rows.filter(row => row.status === 'connected')
      if (!eligible.length)
        throw new Error('No connected accounts here. Check Channels in Maeve and reconnect any expired account.')
      return eligible.map(row => ({
        name: (row.displayName || row.name || row.username || row.id) + ' · ' + row.platform,
        value: row.id
      }))
    }
  }
}
