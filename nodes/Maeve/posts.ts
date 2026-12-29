import { UserError, type IDataObject, type IExecuteFunctions } from 'n8n-workflow'
import { platformFields, requiredMedia, scheduledTime, uuid } from './inputs'
import { MaeveError, attempt, request, requestEnvelope, requestPage } from './shared'

type Action = (
  execution: IExecuteFunctions,
  itemIndex: number,
  workspace: string
) => Promise<IDataObject | IDataObject[]>

const pageSize = 100
const maxListed = 5000
const instant = (value: unknown) => (typeof value === 'string' && value ? Date.parse(value) : null)

function postId(execution: IExecuteFunctions, itemIndex: number) {
  return uuid(execution.getNodeParameter('contentId', itemIndex), 'post ID')
}

const result = (post: IDataObject, values: IDataObject): IDataObject => ({
  id: post.id,
  status: post.status,
  integrationId: post.integrationId,
  appUrl: post.appUrl,
  ...values
})

export const listPosts: Action = async (execution, itemIndex, workspace) => {
  const all = execution.getNodeParameter('returnAll', itemIndex, false) === true
  const limit = all ? maxListed : Number(execution.getNodeParameter('limit', itemIndex, 50))
  if (!Number.isInteger(limit) || limit < 1) throw new UserError('Enter a limit of 1 or more.')
  const { status, integrationId, sortBy, sortDirection } = execution.getNodeParameter(
    'filters',
    itemIndex,
    {}
  ) as IDataObject
  const query: IDataObject = {
    ...(status ? { status } : {}),
    ...(integrationId ? { integrationId: uuid(integrationId, 'connected account ID') } : {}),
    sortBy: sortBy || 'createdAt',
    sortDirection: sortDirection || 'desc'
  }

  // A post created while the pages load moves the later ones along, which would list one of them twice.
  const posts = new Map<unknown, IDataObject>()
  for (let offset = 0; ; offset += pageSize) {
    const { rows, hasMore } = await requestPage(execution, `${workspace}/content`, {
      ...query,
      limit: all ? pageSize : Math.min(pageSize, limit - offset),
      offset
    })
    for (const row of rows) posts.set(row.id, row)
    if (!hasMore || !rows.length || offset + pageSize >= limit) {
      if (all && hasMore && rows.length)
        throw new UserError(`More than ${maxListed} posts match. Add a filter or turn off Return All.`)
      return [...posts.values()]
    }
  }
}

/**
 * The exact post the time change was decided on. Maeve refuses the change if the post was edited since, or if another
 * account would move with it.
 */
async function timeChange(execution: IExecuteFunctions, path: string, post: IDataObject, scheduledAt: string | null) {
  // Approval belongs to one version of a post, so the change names the version under review.
  const review = (post.reviewLifecycle as IDataObject | null | undefined)?.state
  const reviewed = ['pending', 'changes_requested', 'needs_schedule', 'approved', 'overridden'].includes(
    review as string
  )
  const versions = reviewed ? await requestEnvelope(execution, 'GET', `${path}/versions`) : null
  return {
    scheduledAt,
    expectedItems: [
      {
        contentId: post.id,
        expectedVersionId: (versions?.meta?.currentVersionId as string | undefined) ?? null,
        expectedUpdatedAt: post.updatedAt
      }
    ]
  }
}

/** Sends a change with no key of its own. After a lost reply it reads the post to learn whether the change was made. */
async function confirmed(
  change: () => Promise<IDataObject>,
  reread: () => Promise<IDataObject>,
  isDone: (post: IDataObject) => boolean,
  mayBeDone: (error: MaeveError) => boolean = error => error.uncertain
): Promise<IDataObject> {
  const { value, error } = await attempt(change)
  if (!error) return value
  const post = mayBeDone(error) ? (await attempt(reread)).value : undefined
  if (post && isDone(post)) return post
  throw error
}

export const reschedulePost: Action = async (execution, itemIndex, workspace) => {
  const path = `${workspace}/content/${postId(execution, itemIndex)}`
  const scheduledAt = scheduledTime(execution.getNodeParameter('scheduledAt', itemIndex))
  const { expectedScheduledAt } = execution.getNodeParameter('timeOptions', itemIndex, {}) as IDataObject
  const expected = expectedScheduledAt ? scheduledTime(expectedScheduledAt) : null
  const read = () => request(execution, 'GET', path)
  const isDone = (post: IDataObject) => instant(post.scheduledAt) === instant(scheduledAt)

  const post = await read()
  if (!post.scheduledAt || !['scheduled', 'pending_approval'].includes(post.status as string))
    throw new UserError('This post is not scheduled, so it has no time to change. Check its status in Maeve.')
  const previousScheduledAt = post.scheduledAt
  if (isDone(post)) return result(post, { scheduledAt: post.scheduledAt, previousScheduledAt, changed: false })
  if (expected && instant(expected) !== instant(previousScheduledAt))
    throw new UserError(
      `This post is now scheduled for ${previousScheduledAt}, not the time expected. Nothing changed.`
    )

  const body = await timeChange(execution, path, post, scheduledAt)
  await confirmed(() => request(execution, 'PATCH', `${path}/schedule`, body), read, isDone)
  return result(post, { scheduledAt: new Date(scheduledAt).toISOString(), previousScheduledAt, changed: true })
}

export const cancelPost: Action = async (execution, itemIndex, workspace) => {
  const id = postId(execution, itemIndex)
  const path = `${workspace}/content/${id}`
  const read = () => request(execution, 'GET', path)
  const isDone = (post: IDataObject) => !post.scheduledAt && post.scheduleMode !== 'queued'

  const post = await read()
  if (!['draft', 'scheduled', 'pending_approval'].includes(post.status as string))
    throw new UserError('This post was already sent or failed, so there is nothing to cancel. Check it in Maeve.')
  const previousScheduledAt = post.scheduledAt ?? null
  if (isDone(post)) return result(post, { scheduledAt: null, previousScheduledAt, changed: false })

  // A post waiting for its account to get time slots has no time yet, and leaves through the queue.
  const change = post.scheduledAt
    ? { path: `${path}/schedule`, body: await timeChange(execution, path, post, null) }
    : { path: `${workspace}/queue/items/${id}`, body: { action: 'move_to_drafts', expectedScheduledAt: null } }
  const changed = await confirmed(() => request(execution, 'PATCH', change.path, change.body), read, isDone)
  return result(post, { status: changed.status ?? 'draft', scheduledAt: null, previousScheduledAt, changed: true })
}

export const addToQueue: Action = async (execution, itemIndex, workspace) => {
  const contentId = postId(execution, itemIndex)
  const position = execution.getNodeParameter('queuePosition', itemIndex, 'next_open_slot')
  const read = () => request(execution, 'GET', `${workspace}/content/${contentId}`)
  const isDone = (post: IDataObject) => post.scheduleMode === 'queued'

  const post = await read()
  const added = isDone(post)
    ? post
    : await confirmed(
        async () => {
          const reply = await request(execution, 'POST', `${workspace}/queue/items`, {
            items: [{ contentId, position }]
          })
          return (reply.added as IDataObject[])[0]
        },
        read,
        isDone,
        // A repeat that arrives after the first was accepted finds a post that is no longer a draft.
        error => error.uncertain || error.code === 'QUEUE_POST_NOT_MOVABLE'
      )

  // A paused or disconnected account takes posts into its queue and sends nothing until someone resumes it.
  const accountStatus = await readAccountStatus(execution, workspace, post.integrationId as string)
  return result(post, {
    status: isDone(post) ? post.status : added.scheduledAt ? 'scheduled' : 'draft',
    scheduledAt: added.scheduledAt ?? null,
    waitingForTimeSlots: !added.scheduledAt,
    accountStatus,
    changed: !isDone(post)
  })
}

/** The post is already queued when this runs, so a failed read is reported as unknown and never fails the step. */
async function readAccountStatus(execution: IExecuteFunctions, workspace: string, integrationId: string) {
  const { value } = await attempt(() =>
    request(execution, 'GET', `${workspace}/queue`, undefined, undefined, { qs: { integrationId, limit: 1 } })
  )
  return (value?.accounts as IDataObject[] | undefined)?.[0]?.status ?? 'unknown'
}

export const updatePost: Action = async (execution, itemIndex, workspace) => {
  const path = `${workspace}/content/${postId(execution, itemIndex)}`
  const fields = execution.getNodeParameter('updateFields', itemIndex, {}) as IDataObject
  const source = execution.getInputData()[itemIndex].json
  const body = platformFields(fields)
  if (fields.caption !== undefined) {
    if (typeof fields.caption !== 'string' || !fields.caption.trim())
      throw new UserError('The new post text is empty. Map the text or remove the field to keep the current text.')
    body.captions = { canonical: fields.caption }
  }
  // An empty mapping stops here. Reading it as "remove the media" would turn the post into text.
  if (fields.mediaIds !== undefined || source.maeveMediaRequired === true)
    body.contentMedia = requiredMedia(fields.mediaIds, source)
  if (!Object.keys(body).length) throw new UserError('Choose at least one field to update.')

  const { updatedAt, settings } = await request(execution, 'GET', path)
  // PATCH replaces the settings object. Preserve choices omitted from this edit.
  if (body.settings) body.settings = { ...(settings as IDataObject), ...(body.settings as IDataObject) }
  if (!updatedAt) throw new UserError('The post version is missing. Check the post in Maeve.')
  body.expectedUpdatedAt = updatedAt
  const { value, error } = await attempt(() => request(execution, 'PATCH', path, body))
  if (error) {
    if (error.uncertain) throw new UserError('The edit may have been saved. Check the post in Maeve before retrying.')
    throw error
  }
  return value
}
