import { UserError, type IBinaryData, type IDataObject, type IExecuteFunctions } from 'n8n-workflow'
import { createHash } from 'node:crypto'
import { idempotencyKey, optionalInput, uuid } from './inputs'
import { MaeveError, attempt, request, requestUntilKnown } from './shared'

const notSent = 'The file transfer did not finish. Run this step again with the same record ID to continue it.'

/**
 * Sends a file from an earlier step to the Media Room. Maeve decides whether the type, size and storage are allowed.
 * The start carries the record's key and the file's digest, so a repeat finds the same upload and a changed file
 * under the same record is refused.
 */
export async function uploadFile(
  execution: IExecuteFunctions,
  itemIndex: number,
  workspaceId: string
): Promise<IDataObject> {
  const property = execution.getNodeParameter('binaryPropertyName', itemIndex)
  if (typeof property !== 'string' || !property.trim()) throw new UserError('Enter the name of the input file field.')
  const folder = optionalInput(execution, itemIndex, 'folderId')
  const folderId = folder ? uuid(folder, 'folder ID') : undefined
  const key = idempotencyKey(execution, itemIndex, 'upload_file', workspaceId, '')
  const binary = execution.helpers.assertBinaryData(itemIndex, property.trim())

  // n8n keeps large files outside the item. Those are read as a stream, once to describe them and once to send them.
  const id = binary.id
  const buffer = id ? undefined : await execution.helpers.getBinaryDataBuffer(itemIndex, property.trim())
  const open = async () => (id ? execution.helpers.getBinaryStream(id) : buffer!)
  const hash = createHash('sha256')
  let fileSize = 0
  const content = await open()
  for await (const chunk of Buffer.isBuffer(content) ? [content] : content) {
    hash.update(chunk as Buffer)
    fileSize += (chunk as Buffer).length
  }
  if (!fileSize) throw new UserError('The input file is empty.')

  const uploads = `/workspaces/${workspaceId}/media/upload`
  const file = { filename: filename(binary), contentType: binary.mimeType, fileSize, sha256: hash.digest('hex') }
  const start = await requestUntilKnown(() => request(execution, 'POST', uploads, file, { 'Idempotency-Key': key }))
  const sessionId = uuid(start.sessionId, 'upload')
  // No URL means an earlier run already finished this file, so only its details are left to read.
  if (start.uploadUrl !== null) await transfer(execution, start, open, fileSize)

  const media = await requestUntilKnown(() =>
    request(execution, 'POST', `${uploads}/${sessionId}/complete`, folderId ? { folderId } : {}, undefined, {
      timeout: 60000
    })
  )
  return {
    mediaId: uuid(media.id, 'Media Room ID'),
    status: 'ready',
    maeveMediaRequired: true,
    url: media.url,
    thumbnailUrl: media.thumbnailUrl,
    folderId: media.folderId,
    width: media.width,
    height: media.height,
    durationSeconds: media.durationSeconds,
    pageCount: media.pageCount
  }
}

function filename(binary: IBinaryData): string {
  const name = binary.fileName?.trim()
  if (name) return name
  const extension = binary.fileExtension || binary.mimeType.split('/')[1]?.split(/[+;]/)[0]
  return extension ? `upload.${extension}` : 'upload'
}

/** The signed URL is a credential for this one file, so the Maeve key is not sent and errors never repeat the URL. */
async function transfer(
  execution: IExecuteFunctions,
  start: IDataObject,
  open: () => Promise<Buffer | NodeJS.ReadableStream>,
  fileSize: number
) {
  const { uploadUrl, contentType, expiresIn } = start
  if (typeof uploadUrl !== 'string' || !uploadUrl.startsWith('https://') || typeof contentType !== 'string')
    throw new MaeveError(0, notSent)
  // A minute, plus the time the file takes at 256 KB a second, within the life of the URL.
  const timeout = Math.min(60_000 + (fileSize / 262_144) * 1000, Number(expiresIn) * 1000 || 60_000)
  const put = async () =>
    execution.helpers.httpRequest({
      url: uploadUrl,
      method: 'PUT',
      body: await open(),
      headers: { 'Content-Type': contentType, 'Content-Length': String(fileSize) },
      timeout: Math.ceil(timeout),
      disableFollowRedirect: true
    })
  // The URL writes one object, so sending the same bytes again is safe.
  if ((await attempt(put)).error && (await attempt(put)).error) throw new MaeveError(0, notSent)
}
