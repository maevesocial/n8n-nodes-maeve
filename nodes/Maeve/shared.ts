import { sleep } from 'n8n-workflow'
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
    message: string,
    readonly code?: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message)
  }

  /** The reply was lost or unusable, so Maeve may have done the work. */
  get uncertain() {
    return this.status === 0 || this.status >= 500 || this.code === 'IDEMPOTENCY_IN_PROGRESS'
  }
}

// Text the person running the workflow can act on. Anything else Maeve says stays out of the execution log.
const messages: Record<string, string> = {
  IDEMPOTENCY_CONFLICT: 'This record ID was already used with different content. Check the original post in Maeve.',
  IDEMPOTENCY_IN_PROGRESS: 'Maeve is still saving this post. Wait before trying again with the same record ID.',
  IDEMPOTENCY_RESULT_DELETED: 'The original post was deleted. Check Maeve before creating a replacement.',
  REVIEW_REQUIRED: 'Submit the post for approval in Maeve before scheduling or publishing.',
  webhook_limit_reached: 'All webhook slots in this workspace are in use. Remove an unused webhook in Maeve.',
  webhook_signing_secret_changed: 'Remove the old webhook in Maeve, then reconnect the trigger with this key.',
  webhook_link_unavailable: 'This callback is already in use. Reconnect the trigger in n8n.',
  webhook_subscription_changed:
    'This trigger has different settings in Maeve. Remove the old registration before reconnecting.',
  MEDIA_QUOTA_EXCEEDED: 'This file does not fit in the storage left on your Maeve plan. Free up space or upgrade.',
  MEDIA_PENDING_UPLOAD_LIMIT_REACHED:
    'Too many uploads are in progress. Wait for them to finish, then run this step again with the same record ID.',
  MEDIA_FILE_TOO_LARGE: 'This file is larger than Maeve accepts for its type.',
  MEDIA_FORMAT_UNSUPPORTED: 'Maeve cannot use this type of file.',
  MEDIA_CONTENT_TYPE_MISMATCH: 'The file is not the type it says it is. Check the step that produced it.',
  MEDIA_SIZE_MISMATCH: 'The file did not arrive whole. Run this step again with the same record ID.',
  MEDIA_FILE_MISSING_FROM_STORAGE: 'The file did not arrive. Run this step again with the same record ID.',
  MEDIA_STORAGE_UNAVAILABLE: 'Maeve could not store the file. Run this step again with the same record ID.',
  QUEUE_UNAVAILABLE: 'The queue is not available in this workspace yet.',
  QUEUE_CHANGED: 'The queue changed while this step ran, and nothing was added. Run it again.',
  QUEUE_FULL: 'Every time slot in the next year is taken. Add time slots in Maeve or schedule the post for a set time.',
  QUEUE_NO_TIME_SLOTS: 'This account has no time slots. Add time slots in Maeve first.',
  QUEUE_NO_MATCHING_TIME_SLOT:
    'Every time slot on this account is kept for posts with another label. Change the labels or add a time slot.',
  QUEUE_SLOT_UNAVAILABLE: 'That time is not an open time slot this post can use.',
  QUEUE_POST_NOT_MOVABLE: 'Only a draft with a connected account can join the queue. Check the post in Maeve.',
  content_edit_stale: 'This post changed while the step ran. Review the latest version in Maeve before editing again.',
  content_time_change_stale: 'This post changed while the step ran, and its time was not touched. Run the step again.',
  content_root_scope_conflict:
    'This post goes out together with other accounts, so its time was not touched. Change it in Maeve.'
}
const defaults: Record<number, string> = {
  400: 'Check the fields and required media for this account.',
  401: 'Reconnect Maeve using a valid API key.',
  402: 'Check your workspace plan and usage limits in Maeve.',
  403: 'Ask a manager to check the workspace, account and permissions for this connection.',
  404: 'This item is unavailable. Check the workspace and account in Maeve.',
  409: 'This request conflicts with existing settings. Check Maeve before retrying.',
  413: 'This file is larger than Maeve accepts for its type.',
  422: 'Check the post format, account and scheduled time in Maeve.',
  429: 'Maeve is receiving too many requests. Wait before trying again with the same record ID.'
}

function safeError(error: unknown) {
  type Failure = {
    response?: { status?: number; data?: { error?: { code?: string; details?: { retryAfterSeconds?: number } } } }
    statusCode?: number
    httpCode?: string
  }
  const outer = error as Failure & { cause?: Failure }
  const e = outer?.cause?.response ? outer.cause : outer
  // NodeApiError can put a transport code such as ECONNRESET in httpCode.
  const status = Number(e?.response?.status ?? e?.statusCode ?? outer?.httpCode) || 0
  const cause = e?.response?.data?.error
  const code = typeof cause?.code === 'string' ? cause.code : undefined
  const message = code && Object.hasOwn(messages, code) ? messages[code] : defaults[status]
  return new MaeveError(
    status,
    message ?? 'Maeve could not confirm this request. Check Maeve before retrying with the same record ID.',
    code,
    cause?.details?.retryAfterSeconds
  )
}

type Context = IExecuteFunctions | ILoadOptionsFunctions | IHookFunctions
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'
type Extras = { qs?: IDataObject; timeout?: number; emptyResult?: IDataObject }

/** A reply with its meta, for a list's pages and a post's current version. */
export async function requestEnvelope(
  ctx: Context,
  method: Method,
  path: string,
  body?: IDataObject,
  headers?: Record<string, string>,
  { emptyResult, ...extras }: Extras = {}
): Promise<{ data: IDataObject; meta?: IDataObject }> {
  try {
    const response = await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'maeveApi', {
      url: apiBase + path,
      method,
      body,
      headers,
      json: true,
      timeout: 15000,
      disableFollowRedirect: true,
      ...extras
    })
    if (method === 'DELETE') return { data: {} }
    if (response?.data === null && emptyResult) return { data: emptyResult }
    if (!response?.data || typeof response.data !== 'object') throw new Error()
    return response
  } catch (error) {
    throw safeError(error)
  }
}

export async function request(
  ctx: Context,
  method: Method,
  path: string,
  body?: IDataObject,
  headers?: Record<string, string>,
  extras?: Extras
): Promise<IDataObject> {
  return (await requestEnvelope(ctx, method, path, body, headers, extras)).data
}

/** One page of a list, with whether another follows. */
export async function requestPage(
  ctx: Context,
  path: string,
  qs: IDataObject
): Promise<{ rows: IDataObject[]; hasMore: boolean }> {
  const { data, meta } = await requestEnvelope(ctx, 'GET', path, undefined, undefined, { qs })
  if (!Array.isArray(data)) throw new MaeveError(0, 'Maeve returned a list this step cannot read.')
  return { rows: data, hasMore: meta?.hasMore === true }
}

type Attempt<T> = { value: T; error?: undefined } | { value?: undefined; error: MaeveError }

/** A request's reply, or why there is none, for steps that act on a failure instead of stopping. */
export async function attempt<T>(run: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { value: await run() }
  } catch (error) {
    return { error: error instanceof MaeveError ? error : safeError(error) }
  }
}

/**
 * Sends a request that is safe to repeat, and repeats it when its reply was lost. Every caller sends an
 * Idempotency-Key or finishes a named upload, so Maeve answers a repeat with the first result.
 */
export async function untilKnown<T>(run: () => Promise<T>): Promise<Attempt<T>> {
  for (let tries = 1; ; tries++) {
    const reply = await attempt(run)
    if (!reply.error?.uncertain || tries === 3) return reply
    await sleep(Math.min(reply.error.retryAfterSeconds ?? tries, 5) * 1000)
  }
}

export async function requestUntilKnown(run: () => Promise<IDataObject>): Promise<IDataObject> {
  const { value, error } = await untilKnown(run)
  if (error) throw error
  return value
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
export const accountName = (row: IDataObject) =>
  `${row.displayName || row.name || row.username || row.id} · ${row.platform}`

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
      return eligible.map(row => ({ name: accountName(row), value: row.id }))
    },
    async getPlatformOptions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
      const workspaceId = String(this.getCurrentNodeParameter('workspaceId'))
      const accountId = String(this.getCurrentNodeParameter('integrationId'))
      if (!uuid.test(workspaceId) || !uuid.test(accountId)) return []
      const account = await request(this, 'GET', `/workspaces/${workspaceId}/integrations/${accountId}/capabilities`)
      const options = account.options as Array<{ key: string; description: string }> | undefined
      return (options ?? []).map(option => ({ name: option.key, value: option.key, description: option.description }))
    }
  }
}
