import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class SpreadApiApi implements ICredentialType {
	name = 'spreadApiApi';

	displayName = 'SpreadAPI API';

	documentationUrl = 'https://spreadapi.io/docs';

	// One paste-able secret, mirroring the MCP/AI-Connect pattern: the service
	// URL from the service's Integration panel, with ?token=… for protected
	// services. Base URL, service ID and token are all derived from it, so
	// custom deployments work without extra fields. The credential is tested
	// by the node's credentialTest method (fetches the service briefing).
	properties: INodeProperties[] = [
		{
			displayName: 'Service URL',
			name: 'serviceUrl',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'https://spreadapi.io/d/your-service-id?token=svc_tk_…',
			description:
				'Copy the connection URL from your service\'s Integration panel. For token-protected services it includes ?token=…; for public services the plain URL is enough.',
		},
	];
}
