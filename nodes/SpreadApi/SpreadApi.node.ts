import type {
	FieldType,
	IDataObject,
	IExecuteSingleFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IN8nHttpFullResponse,
	INodeExecutionData,
	INodeListSearchResult,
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
 * The credential's Service URL, parsed — or null when no credential is
 * attached (public services need none).
 */
async function getCredentialTarget(
	context: IExecuteSingleFunctions | ILoadOptionsFunctions,
): Promise<ServiceTarget | null> {
	try {
		const credentials = await context.getCredentials('spreadApiApi');
		return parseServiceUrl((credentials.serviceUrl as string) ?? '');
	} catch {
		return null;
	}
}

/**
 * Resolve which service to call from the Service locator. The attached
 * credential supplies base URL and token whenever it points at the same
 * service; a URL-mode value may carry its own ?token=… instead.
 */
async function resolveServiceTarget(
	context: IExecuteSingleFunctions | ILoadOptionsFunctions,
	getParam: (name: string, fallback?: unknown) => unknown,
): Promise<ServiceTarget> {
	const locator = getParam('service', { mode: 'list', value: '' }) as {
		mode: string;
		value: string;
	};
	const value = (locator?.value ?? '').trim();
	if (!value) {
		throw new NodeOperationError(context.getNode(), 'Select the service first', {
			description:
				'Pick it From List (shows the credential\'s service), or choose it By URL / By ID for public services',
		});
	}

	const credentialTarget = await getCredentialTarget(context);

	if (locator.mode === 'url') {
		const target = parseServiceUrl(value);
		if (!target) {
			throw new NodeOperationError(context.getNode(), 'Not a valid SpreadAPI service URL', {
				description:
					'Paste a service URL like https://spreadapi.io/d/your-service-id (execute and MCP URLs work too)',
			});
		}
		// URL without its own token: borrow the credential's for the same service
		if (!target.token && credentialTarget?.serviceId === target.serviceId) {
			target.token = credentialTarget.token;
		}
		return target;
	}

	// list / id mode — the value is the service ID
	if (credentialTarget?.serviceId === value) {
		return credentialTarget;
	}
	return { baseUrl: credentialTarget?.baseUrl ?? DEFAULT_BASE_URL, serviceId: value };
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
				displayName: 'Service',
				name: 'service',
				type: 'resourceLocator',
				default: { mode: 'list', value: '' },
				required: true,
				description: 'The published SpreadAPI service to call',
				modes: [
					{
						// n8n's frontend hardcodes the label for mode name 'list'
						// ("From list") and binds the whole list behavior to that
						// name — a custom displayName is ignored and renaming the
						// mode would break the dropdown. Keep the platform label.
						displayName: 'From List',
						name: 'list',
						type: 'list',
						hint: 'The service your credential\'s URL points at — click to confirm',
						typeOptions: {
							searchListMethod: 'searchServices',
							searchable: false,
						},
					},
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
					loadOptionsDependsOn: ['service.value'],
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
		// The credential test lives declaratively on the credential class
		// (SpreadApiApi.test) — no helper calls needed here.
		listSearch: {
			/**
			 * "From List" service picker. Without an account-wide listing API,
			 * the list contains exactly the credential's service — the pick is
			 * what triggers n8n to load the input form (resource mappers only
			 * fetch after a dependency changes, never on a fresh node).
			 */
			async searchServices(this: ILoadOptionsFunctions): Promise<INodeListSearchResult> {
				const credentialTarget = await getCredentialTarget(this);
				if (!credentialTarget) {
					throw new NodeOperationError(
						this.getNode(),
						'Attach a SpreadAPI credential to pick from the list',
						{
							description:
								"The credential's Service URL identifies your service — or choose it By URL / By ID instead",
						},
					);
				}

				// The briefing provides the display name; fall back to the ID
				let name = credentialTarget.serviceId;
				try {
					const response = (await this.helpers.httpRequest({
						method: 'GET',
						url: `${credentialTarget.baseUrl}/d/${encodeURIComponent(credentialTarget.serviceId)}`,
						qs: credentialTarget.token ? { token: credentialTarget.token } : {},
						json: true,
					})) as { service?: { name?: string } };
					name = response.service?.name || name;
				} catch {
					// Unreachable service still shows up as its ID; execution will surface the real error
				}

				return {
					results: [
						{
							name,
							value: credentialTarget.serviceId,
							url: `${credentialTarget.baseUrl}/d/${encodeURIComponent(credentialTarget.serviceId)}`,
						},
					],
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
