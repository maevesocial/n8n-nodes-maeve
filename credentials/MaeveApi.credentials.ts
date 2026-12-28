import type { IAuthenticateGeneric, ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow'
import { apiBase } from '../nodes/Maeve/shared'

export class MaeveApi implements ICredentialType {
  icon = { light: 'file:../nodes/Maeve/maeve.svg', dark: 'file:../nodes/Maeve/maeve-dark.svg' } as const
  name = 'maeveApi'
  displayName = 'Maeve Social API'
  documentationUrl = 'https://api.maevesocial.com/docs'
  properties: INodeProperties[] = [
    {
      displayName: 'API Key',
      name: 'apiKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      description:
        'In Maeve, open Settings → Developer → API keys. Ask a manager to create a separate key for this workspace. It can also create posts if the owner has permission.'
    }
  ]
  authenticate: IAuthenticateGeneric = {
    type: 'generic',
    properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } }
  }
  test: ICredentialTestRequest = { request: { method: 'GET', url: apiBase + '/workspaces' } }
}
