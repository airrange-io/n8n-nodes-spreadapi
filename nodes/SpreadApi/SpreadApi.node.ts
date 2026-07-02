import type {
	FieldType,
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	IDataObject,
	IExecuteSingleFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IN8nHttpFullResponse,
	INodeCredentialTestResult,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	ResourceMapperFields,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

const DEFAULT_BASE_URL = 'https://spreadapi.io';

// Matches any SpreadAPI service URL:
// /d/{id}, /api/v1/services/{id}[/execute], /api/mcp/service/{id}
const SERVICE_URL_REGEX = 'https?://[^/]+/(?:api/v1/services|api/mcp/service|d)/([^/?#\\s]+)';
const SERVICE_URL_VALIDATION_REGEX = `^${SERVICE_URL_REGEX}.*$`;

interface ServiceTarget {
	baseUrl: string;
	serviceId: string;
	token?: string;
}

interface DiscoveredParameter {
	name: string;
	title?: string;
	type?: string;
	required?: boolean;
	description?: string;
	format?: string;
	allowedValues?: Array<string | number>;
}

/**
 * Parse any SpreadAPI service URL (discovery, execute, or MCP form) into base
 * URL, service ID and optional ?token=… — the single place URL knowledge lives.
 */
function parseServiceUrl(raw: string): ServiceTarget | null {
	const trimmed = (raw ?? '').trim();
	const match = trimmed.match(new RegExp(`^${SERVICE_URL_REGEX}`));
	if (!match) return null;

	const tokenMatch = trimmed.match(/[?&]token=([^&#\s]+)/);
	return {
		baseUrl: match[0].slice(0, match[0].indexOf('/', 'https://'.length)),
		serviceId: decodeURIComponent(match[1]),
		token: tokenMatch ? decodeURIComponent(tokenMatch[1]) : undefined,
	};
}

/**
 * Resolve which service to call: from the credential's Service URL (default)
 * or from the node's own Custom URL/ID setting.
 */
async function resolveServiceTarget(
	context: IExecuteSingleFunctions | ILoadOptionsFunctions,
	getParam: (name: string, fallback?: unknown) => unknown,
): Promise<ServiceTarget> {
	const source = (getParam('serviceSource', 'credential') as string) ?? 'credential';

	if (source === 'custom') {
		const locator = getParam('service', { mode: 'url', value: '' }) as {
			mode: string;
			value: string;
		};
		const value = (locator?.value ?? '').trim();
		if (!value) {
			throw new NodeOperationError(context.getNode(), 'Set the custom service URL or ID');
		}
		if (locator.mode === 'url') {
			const target = parseServiceUrl(value);
			if (!target) {
				throw new NodeOperationError(context.getNode(), 'Not a valid SpreadAPI service URL', {
					description:
						'Paste a service URL like https://spreadapi.io/d/your-service-id (execute and MCP URLs work too)',
				});
			}
			return target;
		}
		return { baseUrl: DEFAULT_BASE_URL, serviceId: value };
	}

	let serviceUrl: string | undefined;
	try {
		const credentials = await context.getCredentials('spreadApiApi');
		serviceUrl = credentials.serviceUrl as string;
	} catch {
		// handled below
	}
	if (!serviceUrl) {
		throw new NodeOperationError(context.getNode(), 'No SpreadAPI credential attached', {
			description:
				'Attach a credential with your service URL — or set "Service Source" to Custom for public services',
		});
	}
	const target = parseServiceUrl(serviceUrl);
	if (!target) {
		throw new NodeOperationError(
			context.getNode(),
			'The credential\'s Service URL is not a valid SpreadAPI service URL',
		);
	}
	return target;
}

async function applyTargetToRequest(
	context: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
	path: (serviceId: string) => string,
): Promise<ServiceTarget> {
	const target = await resolveServiceTarget(context, (name, fallback) =>
		context.getNodeParameter(name, fallback),
	);
	requestOptions.baseURL = target.baseUrl;
	requestOptions.url = path(encodeURIComponent(target.serviceId));
	if (target.token) {
		requestOptions.headers = {
			...requestOptions.headers,
			Authorization: `Bearer ${target.token}`,
		};
	}
	return target;
}

/**
 * Assemble the execute-request body from either the name/value fields or the
 * JSON input. Values are passed through untouched — SpreadAPI's server-side
 * validation and type coercion is the single source of truth, shared with
 * every other integration.
 */
async function prepareCalculateRequest(
	this: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	await applyTargetToRequest(this, requestOptions, (id) => `/api/v1/services/${id}/execute`);

	const specifyInputs = this.getNodeParameter('specifyInputs', 'fields') as string;
	let inputs: IDataObject = {};

	if (specifyInputs === 'json') {
		const raw = this.getNodeParameter('inputsJson', '{}');
		let parsed: unknown = raw;
		if (typeof raw === 'string') {
			try {
				parsed = JSON.parse(raw);
			} catch {
				throw new NodeOperationError(this.getNode(), 'Inputs (JSON) is not valid JSON', {
					description: 'Provide a JSON object like {"amount": 300000, "rate": 0.05}',
				});
			}
		}
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			throw new NodeOperationError(this.getNode(), 'Inputs (JSON) must be a JSON object', {
				description: 'Provide key/value pairs like {"amount": 300000, "rate": 0.05}',
			});
		}
		inputs = parsed as IDataObject;
	} else {
		const mapped = this.getNodeParameter('inputs', {}) as { value?: IDataObject | null };
		for (const [name, value] of Object.entries(mapped?.value ?? {})) {
			// Skip untouched optional fields; false and 0 are real values
			if (value === null || value === undefined || value === '') continue;
			inputs[name] = value;
		}
	}

	requestOptions.body = { inputs };

	const options = this.getNodeParameter('options', {}) as { bypassCache?: boolean };
	if (options.bypassCache) {
		requestOptions.qs = { ...(requestOptions.qs ?? {}), nocache: 'true' };
	}

	return requestOptions;
}

async function prepareGetDetailsRequest(
	this: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	await applyTargetToRequest(this, requestOptions, (id) => `/d/${id}`);
	return requestOptions;
}

/**
 * Flatten the execute response to `{ outputName: value }` per item — the shape
 * n8n users actually map from. The raw API response stays available via the
 * "Simplify Output" option.
 */
async function simplifyCalculateOutput(
	this: IExecuteSingleFunctions,
	items: INodeExecutionData[],
	_response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const options = this.getNodeParameter('options', {}) as { simplify?: boolean };
	if (options.simplify === false) return items;

	return items.map((item) => {
		const outputs = (item.json as IDataObject).outputs;
		if (!Array.isArray(outputs)) return item;

		const flat: IDataObject = {};
		for (const output of outputs as Array<{ name?: string; value?: unknown }>) {
			if (output?.name !== undefined) flat[output.name] = (output.value ?? null) as IDataObject[string];
		}
		return { json: flat, pairedItem: item.pairedItem };
	});
}

export class SpreadApi implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SpreadAPI',
		name: 'spreadApi',
		icon: 'file:spreadapi.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{ $parameter["operation"] === "calculate" ? "Calculate" : "Get Service Details" }}',
		description: 'Run spreadsheet calculations with SpreadAPI',
		defaults: {
			name: 'SpreadAPI',
		},
		usableAsTool: true,
		inputs: ['main'],
		outputs: ['main'],
		credentials: [
			{
				name: 'spreadApiApi',
				// Public services work without a credential (Service Source: Custom)
				required: false,
				testedBy: 'spreadApiApiTest',
			},
		],
		requestDefaults: {
			headers: {
				Accept: 'application/json',
				'Content-Type': 'application/json',
			},
		},
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Calculate',
						value: 'calculate',
						action: 'Run a calculation',
						description: 'Send input values to a service and get the calculated outputs',
						routing: {
							request: {
								method: 'POST',
							},
							send: {
								preSend: [prepareCalculateRequest],
							},
							output: {
								postReceive: [simplifyCalculateOutput],
							},
						},
					},
					{
						name: 'Get Service Details',
						value: 'getDetails',
						action: 'Get service details',
						description: "Get a service's input parameters, outputs and usage documentation",
						routing: {
							request: {
								method: 'GET',
							},
							send: {
								preSend: [prepareGetDetailsRequest],
							},
						},
					},
				],
				default: 'calculate',
			},
			{
				displayName: 'Service Source',
				name: 'serviceSource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'From Credential',
						value: 'credential',
						description: 'Use the service URL stored in the attached SpreadAPI credential',
					},
					{
						name: 'Custom',
						value: 'custom',
						description: 'Specify a public service by URL or ID',
					},
				],
				default: 'credential',
			},
			{
				displayName: 'Service',
				name: 'service',
				type: 'resourceLocator',
				default: { mode: 'url', value: '' },
				required: true,
				displayOptions: {
					show: {
						serviceSource: ['custom'],
					},
				},
				description: 'The public SpreadAPI service to call',
				modes: [
					{
						displayName: 'By URL',
						name: 'url',
						type: 'string',
						placeholder: 'e.g. https://spreadapi.io/d/mortgage-calc-a1b2c3',
						extractValue: {
							type: 'regex',
							regex: SERVICE_URL_REGEX,
						},
						validation: [
							{
								type: 'regex',
								properties: {
									regex: SERVICE_URL_VALIDATION_REGEX,
									errorMessage:
										'Paste any SpreadAPI service URL (discovery, execute, or MCP URL)',
								},
							},
						],
					},
					{
						displayName: 'By ID',
						name: 'id',
						type: 'string',
						placeholder: 'e.g. mortgage-calc-a1b2c3',
					},
				],
			},
			{
				displayName: 'Specify Inputs',
				name: 'specifyInputs',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						operation: ['calculate'],
					},
				},
				options: [
					{
						name: 'Using Fields Below',
						value: 'fields',
						description: 'Pick input parameters from a list and set each value',
					},
					{
						name: 'Using JSON',
						value: 'json',
						description: 'Provide all inputs as one JSON object',
					},
				],
				default: 'fields',
			},
			{
				displayName: 'Inputs',
				name: 'inputs',
				type: 'resourceMapper',
				noDataExpression: true,
				default: {
					mappingMode: 'defineBelow',
					value: null,
				},
				required: true,
				displayOptions: {
					show: {
						operation: ['calculate'],
						specifyInputs: ['fields'],
					},
				},
				typeOptions: {
					loadOptionsDependsOn: ['serviceSource', 'service.value'],
					resourceMapper: {
						resourceMapperMethod: 'getInputFields',
						mode: 'add',
						fieldWords: {
							singular: 'input',
							plural: 'inputs',
						},
						addAllFields: true,
						supportAutoMap: false,
					},
				},
			},
			{
				displayName: 'Inputs (JSON)',
				name: 'inputsJson',
				type: 'json',
				displayOptions: {
					show: {
						operation: ['calculate'],
						specifyInputs: ['json'],
					},
				},
				default: '{}',
				description:
					'All input values as one JSON object, e.g. {"amount": 300000, "rate": 0.05}. Pass percentages as decimals (5% → 0.05).',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				displayOptions: {
					show: {
						operation: ['calculate'],
					},
				},
				default: {},
				options: [
					{
						displayName: 'Bypass Cache',
						name: 'bypassCache',
						type: 'boolean',
						default: false,
						description: 'Whether to force a fresh calculation instead of using cached results',
					},
					{
						displayName: 'Simplify Output',
						name: 'simplify',
						type: 'boolean',
						default: true,
						description:
							'Whether to return the outputs as a flat object instead of the raw API response',
					},
				],
			},
		],
	};

	methods = {
		credentialTest: {
			/**
			 * Validates the pasted Service URL end-to-end: URL shape, service
			 * exists/published, and — when a token is included — that the token
			 * is accepted.
			 */
			async spreadApiApiTest(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				const target = parseServiceUrl((credential.data?.serviceUrl as string) ?? '');
				if (!target) {
					return {
						status: 'Error',
						message:
							'Not a valid SpreadAPI service URL — copy it from the service\'s Integration panel',
					};
				}

				try {
					await this.helpers.request({
						method: 'GET',
						uri: `${target.baseUrl}/d/${encodeURIComponent(target.serviceId)}`,
						qs: target.token ? { token: target.token } : {},
						json: true,
					});
				} catch (error) {
					const statusCode = (error as { statusCode?: number }).statusCode;
					if (statusCode === 401 || statusCode === 403) {
						return { status: 'Error', message: 'The token in the URL was rejected' };
					}
					if (statusCode === 404) {
						return { status: 'Error', message: 'Service not found or not published' };
					}
					return { status: 'Error', message: `Could not reach the service (${statusCode ?? 'network error'})` };
				}

				return {
					status: 'OK',
					message: target.token ? 'Service reachable, token valid' : 'Service reachable',
				};
			},
		},
		resourceMapping: {
			/**
			 * Build a typed input form from the service's discovery briefing:
			 * enums become dropdowns, booleans toggles, numbers number fields,
			 * required fields are enforced. Field order follows the service
			 * author's parameter order.
			 */
			async getInputFields(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
				const target = await resolveServiceTarget(this, (name, fallback) =>
					this.getCurrentNodeParameter(name) ?? fallback,
				);

				const response = (await this.helpers.httpRequest({
					method: 'GET',
					url: `${target.baseUrl}/d/${encodeURIComponent(target.serviceId)}`,
					qs: target.token ? { token: target.token } : {},
					json: true,
				})) as { parameters?: { inputs?: DiscoveredParameter[] } };

				const inputs = response.parameters?.inputs ?? [];
				if (inputs.length === 0) {
					throw new NodeOperationError(
						this.getNode(),
						`Service "${target.serviceId}" has no input parameters or is not published`,
					);
				}

				return {
					fields: inputs.map((input) => {
						const hasOptions = (input.allowedValues?.length ?? 0) > 0;
						let type: FieldType = 'string';
						if (hasOptions) type = 'options';
						else if (input.type === 'number') type = 'number';
						else if (input.type === 'boolean') type = 'boolean';

						const percentageHint =
							input.format === 'percentage' ? ' (decimal — 5% is 0.05)' : '';

						return {
							id: input.name,
							displayName: `${input.title ?? input.name}${percentageHint}`,
							required: input.required === true,
							defaultMatch: false,
							canBeUsedToMatch: false,
							display: true,
							type,
							options: hasOptions
								? input.allowedValues!.map((value) => ({
										name: String(value),
										value,
									}))
								: undefined,
						};
					}),
				};
			},
		},
	};
}
