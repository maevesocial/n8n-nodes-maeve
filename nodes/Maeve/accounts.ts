import { NodeOperationError, UserError, type IDataObject, type IExecuteFunctions } from 'n8n-workflow'
import { idempotencyKey, uuid } from './inputs'
import { accountName, request, untilKnown } from './shared'

const maxAccounts = 25

export function accountIds(value: unknown): string[] {
  const values = typeof value === 'string' ? value.split(',') : value
  if (!Array.isArray(values) || !values.length) throw new UserError('Choose at least one connected account.')
  const ids = values.map(id => uuid(id, 'connected account ID'))
  if (new Set(ids).size !== ids.length) throw new UserError('Choose each connected account once.')
  if (ids.length > maxAccounts) throw new UserError(`Choose up to ${maxAccounts} connected accounts for one step.`)
  return ids
}

/**
 * Creates one post for each account. Each has the key a single-account step would give it, whatever the order of the
 * accounts, so a repeat returns the posts already saved and creates only the ones that are missing.
 */
export async function createForAccounts(
  execution: IExecuteFunctions,
  itemIndex: number,
  { operation, workspaceId, body, ids }: { operation: string; workspaceId: string; body: IDataObject; ids: string[] }
): Promise<IDataObject[]> {
  const targets = ids.map(id => ({ id, key: idempotencyKey(execution, itemIndex, operation, workspaceId, id) }))
  const names = await checkAccounts(execution, workspaceId, ids, body)

  const results: IDataObject[] = []
  let stopped: string | undefined
  for (const { id, key } of targets) {
    const account = { integrationId: id, account: names.get(id) }
    if (stopped) {
      results.push({ ...account, outcome: 'not_sent', error: stopped })
      continue
    }
    const reply = await untilKnown(() =>
      request(
        execution,
        'POST',
        `/workspaces/${workspaceId}/content`,
        { ...body, integrationId: id },
        { 'Idempotency-Key': key }
      )
    )
    if (!reply.error) {
      results.push({ ...reply.value, ...account, outcome: 'accepted' })
      continue
    }
    results.push({ ...account, outcome: reply.error.uncertain ? 'unknown' : 'failed', error: reply.error.message })
    // The next account would get the same answer.
    if (reply.error.status === 401 || reply.error.status === 429) {
      stopped = 'Not checked on this run. A previous run may have saved this post. ' + reply.error.message
    }
  }

  const missing = results.filter(result => result.outcome !== 'accepted')
  if (missing.length && !execution.continueOnFail())
    throw partialFailure(execution, itemIndex, results, missing, stopped)
  return results
}

/** Every account is checked before the first post is sent, so a wrong choice cannot leave half of them saved. */
async function checkAccounts(
  execution: IExecuteFunctions,
  workspaceId: string,
  ids: string[],
  body: IDataObject
): Promise<Map<string, string>> {
  const integrations = `/workspaces/${workspaceId}/integrations`
  const rows = await request(execution, 'GET', integrations)
  const byId = new Map((Array.isArray(rows) ? rows : []).map((row: IDataObject) => [row.id as string, row]))
  const accounts = ids.map(id => {
    const row = byId.get(id)
    if (!row) throw new UserError(`Account ${id} is not in this workspace. Nothing was sent.`)
    if (row.status !== 'connected')
      throw new UserError(`${accountName(row)} is not connected. Reconnect it in Maeve. Nothing was sent.`)
    return row
  })
  if (body.settings && new Set(accounts.map(row => row.platform)).size > 1)
    throw new UserError('Platform Settings belong to one platform. Use a separate step for each platform.')

  // A draft may still be missing its media or title.
  if (body.intent !== 'draft') {
    const media = (body.contentMedia as IDataObject[] | undefined)?.length ?? 0
    for (const row of accounts) {
      const { content = {} } = (await request(execution, 'GET', `${integrations}/${row.id}/capabilities`)) as {
        content?: { requiresMedia?: boolean; requiresTitle?: boolean; maxMedia?: number }
      }
      const problem =
        content.requiresMedia && !media
          ? 'needs media'
          : content.requiresTitle && !body.publishTitle
            ? 'needs a title'
            : content.maxMedia !== undefined && media > content.maxMedia
              ? `takes up to ${content.maxMedia} media items`
              : ''
      if (problem) throw new UserError(`${accountName(row)} ${problem}. Nothing was sent.`)
    }
  }
  return new Map(accounts.map(row => [row.id as string, accountName(row)]))
}

function partialFailure(
  execution: IExecuteFunctions,
  itemIndex: number,
  results: IDataObject[],
  missing: IDataObject[],
  stopped?: string
) {
  const labels: Record<string, string> = { failed: 'Not saved', unknown: 'Not confirmed', not_sent: 'Not checked' }
  return new NodeOperationError(
    execution.getNode(),
    (stopped
      ? `Confirmed ${results.length - missing.length} of ${results.length} posts on this run. Earlier saves may still exist. `
      : `Saved ${results.length - missing.length} of ${results.length} posts. `) +
      'Run this step again with the same record ID and inputs to finish. Saved posts are not created again.',
    {
      itemIndex,
      description: results
        .map(result =>
          result.outcome === 'accepted'
            ? `Saved: ${result.account}, post ${result.id}`
            : `${labels[result.outcome as string]}: ${result.account}. ${result.error}`
        )
        .join('\n')
    }
  )
}
