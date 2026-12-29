import { UserError, type IDataObject, type IExecuteFunctions } from 'n8n-workflow'
import { createHash } from 'node:crypto'

const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const scheduledTimePattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

export function uuid(value: unknown, field: string): string {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!uuidPattern.test(id)) throw new UserError(`Choose a valid ${field}.`)
  return id
}

export function scheduledTime(value: unknown): string {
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

export function optionalInput(
  execution: IExecuteFunctions,
  itemIndex: number,
  name: 'automationLabel' | 'caption' | 'folderId'
): unknown {
  if (execution.getNode().typeVersion < 3) return execution.getNodeParameter(name, itemIndex, '')
  const fields = execution.getNodeParameter('additionalFields', itemIndex, {}) as IDataObject
  return fields[name] ?? ''
}

export function idempotencyKey(
  execution: IExecuteFunctions,
  itemIndex: number,
  operation: string,
  workspaceId: string,
  integrationId: string
): string {
  const workflowId = execution.getWorkflow().id
  const nodeId = execution.getNode().id
  const labelInput = optionalInput(execution, itemIndex, 'automationLabel')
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

const isEmpty = (mapped: unknown) =>
  mapped === undefined || mapped === null || (typeof mapped === 'string' && !mapped.trim())

/** Media a step must have: every mapped item is an ID, and a file from the step before is ready and among them. */
export function requiredMedia(mapped: unknown, source: IDataObject): IDataObject[] {
  if (isEmpty(mapped)) throw new UserError('This post requires a ready Media Room ID.')
  if (typeof mapped === 'string' && mapped.split(',').some(id => !id.trim()))
    throw new UserError('One of the mapped media items is empty. Map a ready Media Room ID for each one.')
  const contentMedia = media(mapped)
  assertReadySource(contentMedia, source)
  return contentMedia
}

// A direct handoff from an import or upload must also be safe when n8n continues after an error.
function assertReadySource(contentMedia: IDataObject[], source: IDataObject) {
  if (
    source.maeveMediaRequired === true &&
    (source.status !== 'ready' || !contentMedia.some(item => item.mediaId === source.mediaId))
  ) {
    throw new UserError('Wait for Get Imported Media and map its Media Room ID before creating this post.')
  }
}

export function chosenMedia(execution: IExecuteFunctions, itemIndex: number, source: IDataObject): IDataObject[] {
  const mapped = execution.getNodeParameter('mediaIds', itemIndex, '')
  if (execution.getNode().typeVersion >= 2) {
    const mode = execution.getNodeParameter('mediaMode', itemIndex, '')
    if (mode === 'text_only') {
      if (source.maeveMediaRequired === true)
        throw new UserError(
          'This input comes from a media import. Wait for a ready Media Room ID and choose Media required.'
        )
      if (!isEmpty(mapped))
        throw new UserError('This step is set to Text only. Remove the media or choose Media required.')
      return []
    }
    if (mode !== 'media_required') throw new UserError('Choose Text only or Media required for this step.')
    return requiredMedia(mapped, source)
  }
  const contentMedia = media(mapped)
  assertReadySource(contentMedia, source)
  if (!contentMedia.length && execution.getNodeParameter('requireMedia', itemIndex, false))
    throw new UserError('This post requires a ready Media Room ID.')
  return contentMedia
}

/** A JSON field, which n8n gives as text or, from an expression, as an object. */
function jsonObject(value: unknown, field: string): IDataObject {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      parsed = undefined
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new UserError(`Enter ${field} as a JSON object.`)
  return parsed as IDataObject
}

/** The platform choices a new step can send. A blank one is left out, so Maeve uses its default. */
export function platformFields(fields: IDataObject): IDataObject {
  const body: IDataObject = {}
  for (const name of ['postType', 'publishTitle', 'firstComment']) {
    const value = fields[name]
    if (typeof value === 'string' && value.trim()) body[name] = value
  }
  if (!isEmpty(fields.settings)) {
    const settings = jsonObject(fields.settings, 'Platform Settings')
    if (Object.keys(settings).length) body.settings = settings
  }
  return body
}
