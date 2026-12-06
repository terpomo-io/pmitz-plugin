#!/usr/bin/env node
// Pmitz local MCP server.
//
// An MCP server that lets a coding assistant inspect and change a Pmitz server through its REST API.
// It has no dependencies and needs Node.js 18 or newer. It runs in one of two ways:
//
//   pmitz-mcp           over stdio, started by the assistant. The API key comes from the environment.
//   pmitz-mcp --http    over HTTP on this machine, started by you. The assistant sends the API key with
//                       each request, in the X-Api-Key header or as a bearer token; nothing is stored.
//
// Tool arguments can never change the destination, supply a credential, or leave read-only mode.
//
//   PMITZ_BASE_URL       Base URL of the Pmitz server, for example http://127.0.0.1:8080
//   PMITZ_API_KEY        API key of that server, for stdio. Sent only in the X-Api-Key header to PMITZ_BASE_URL.
//   PMITZ_MCP_READ_ONLY  Optional. Set to "true" to offer only the tools that read.
//   PMITZ_MCP_PORT       Optional, for --http. Port to listen on, 8090 by default.
//   PMITZ_MCP_HOST       Optional, for --http. Address to listen on, 127.0.0.1 by default.

import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SERVER_NAME = 'pmitz';
const SERVER_VERSION = '0.2.1';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const REQUEST_TIMEOUT_MS = 15000;
const GROUP_TYPES = ['subscriptions', 'users', 'directory-groups'];
const SUBSCRIPTION_STATUSES = ['TRIAL', 'TRIAL_ENDED', 'PENDING', 'ACTIVE', 'SUSPENDED', 'EXPIRED',
	'PENDING_CANCELLATION', 'CANCELLED', 'TERMINATED', 'ENDED'];
const LIMIT_TYPES = ['CountLimit', 'CalendarPeriodRateLimit'];
const PERIODICITIES = ['HOUR', 'DAY', 'WEEK', 'MONTH', 'YEAR'];
const PRODUCT_EXAMPLE = '{"productId":"reports","features":[{"featureId":"export","limits":['
	+ '{"type":"CalendarPeriodRateLimit","id":"monthly-exports","quota":3,"periodicity":"MONTH"}]},'
	+ '{"featureId":"audit-log","limits":[]}],"plans":[{"planId":"free","includedFeatures":["export"]},'
	+ '{"planId":"pro","includedFeatures":["export","audit-log"],"limitsOverride":['
	+ '{"type":"CalendarPeriodRateLimit","id":"monthly-exports","quota":100,"periodicity":"MONTH"}]}]}';

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

// Every setting is read by its own name, so that what this program reads from the environment is plain to see.
const SETTINGS = {
	PMITZ_BASE_URL: () => process.env.PMITZ_BASE_URL,
	PMITZ_API_KEY: () => process.env.PMITZ_API_KEY,
	PMITZ_MCP_READ_ONLY: () => process.env.PMITZ_MCP_READ_ONLY,
	PMITZ_MCP_PORT: () => process.env.PMITZ_MCP_PORT,
	PMITZ_MCP_HOST: () => process.env.PMITZ_MCP_HOST,
};

function readSetting(name) {
	const value = (SETTINGS[name]() ?? '').trim();
	// A host that did not fill in a placeholder passes it through literally; treat that as unset.
	return value && !value.startsWith('${') ? value : '';
}

function normalizeBaseUrl(value) {
	if (!value) {
		return null;
	}
	let url;
	try {
		url = new URL(value);
	}
	catch {
		return null;
	}
	if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password
			|| url.search || url.hash) {
		return null;
	}
	const path = url.pathname.replace(/\/+$/, '');
	return `${url.protocol}//${url.host}${path}`;
}

// The key comes from the environment for stdio, and from each request for HTTP.
function loadConfig(apiKeyFromRequest) {
	const rawBaseUrl = readSetting('PMITZ_BASE_URL');
	const baseUrl = normalizeBaseUrl(rawBaseUrl);
	const overHttp = apiKeyFromRequest !== undefined;
	const apiKey = overHttp ? apiKeyFromRequest : readSetting('PMITZ_API_KEY');
	const readOnly = ['1', 'true', 'yes', 'on'].includes(readSetting('PMITZ_MCP_READ_ONLY').toLowerCase());

	const problems = [];
	if (!rawBaseUrl) {
		problems.push('PMITZ_BASE_URL is not set.');
	}
	else if (!baseUrl) {
		problems.push('PMITZ_BASE_URL must be an http or https URL without credentials, query or fragment.');
	}
	if (!apiKey) {
		problems.push(overHttp
			? 'No API key was sent. Enter the Pmitz API key in the settings of this MCP server in your assistant.'
			: 'PMITZ_API_KEY is not set.');
	}

	return {
		baseUrl,
		apiKey,
		problems,
		readOnly,
	};
}

// ---------------------------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------------------------

const subjectProperties = {
	groupType: {
		type: 'string',
		enum: GROUP_TYPES,
		description: 'Kind of subject. Use "subscriptions" when access depends on a plan.',
	},
	groupId: { type: 'string', description: 'Identifier of the subscription, user or directory group.' },
	productId: { type: 'string', description: 'Product ID from the catalog.' },
	featureId: { type: 'string', description: 'Feature ID inside that product.' },
};
const subjectRequired = ['groupId', 'productId', 'featureId'];
const unitsProperty = {
	type: 'object',
	description: 'Units per limit ID, for example {"monthly-exports": 1}. Each value is a positive integer.',
	additionalProperties: { type: 'integer', minimum: 1 },
};

const limitSchema = {
	type: 'object',
	description: 'One limit. A CountLimit is a total with no automatic reset and takes "count". A '
		+ 'CalendarPeriodRateLimit resets every calendar period and takes "quota" and "periodicity".',
	properties: {
		type: { type: 'string', enum: LIMIT_TYPES, description: 'Kind of limit.' },
		id: { type: 'string', description: 'Limit ID, unique within the product, for example "monthly-exports".' },
		count: { type: 'integer', minimum: 1, description: 'CountLimit only: units allowed in total.' },
		quota: { type: 'integer', minimum: 1, description: 'CalendarPeriodRateLimit only: units allowed per period.' },
		periodicity: { type: 'string', enum: PERIODICITIES, description: 'CalendarPeriodRateLimit only: the period.' },
		unit: { type: 'string', description: 'Optional label for what is counted, for example "exports".' },
	},
	required: ['type', 'id'],
	additionalProperties: false,
};
const productSchema = {
	type: 'object',
	description: 'One product object. Example with a Free plan of 3 exports a month and a Pro plan of 100: '
		+ PRODUCT_EXAMPLE,
	properties: {
		productId: { type: 'string', description: 'New product ID.' },
		features: {
			type: 'array',
			description: 'The features of the product. Limits are defined here, once per feature.',
			items: {
				type: 'object',
				properties: {
					featureId: { type: 'string', description: 'Feature ID, unique within the product.' },
					limits: {
						type: 'array',
						description: 'Default limits of the feature. Leave empty for a feature that is only on or off.',
						items: limitSchema,
					},
				},
				required: ['featureId'],
				additionalProperties: false,
			},
		},
		plans: {
			type: 'array',
			description: 'The plans a subscription can be on.',
			items: {
				type: 'object',
				properties: {
					planId: { type: 'string', description: 'Plan ID, unique within the product.' },
					description: { type: 'string', description: 'Optional description of the plan.' },
					includedFeatures: {
						type: 'array',
						description: 'Feature IDs this plan gives access to. A feature left out is not allowed.',
						items: { type: 'string' },
					},
					limitsOverride: {
						type: 'array',
						description: 'Complete limit objects that replace, for this plan, the feature limit with the same id.',
						items: limitSchema,
					},
				},
				required: ['planId', 'includedFeatures'],
				additionalProperties: false,
			},
		},
	},
	required: ['productId', 'features'],
	additionalProperties: false,
};

const TOOLS = [
	{
		name: 'pmitz_connection_status',
		title: 'Show connection status',
		write: false,
		description: 'Shows which Pmitz server these tools are configured for, whether it is reachable, and '
			+ 'whether it is in read-only mode. It never shows the API key.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
	},
	{
		name: 'pmitz_verify_entitlement',
		title: 'Check feature access',
		write: false,
		description: 'Checks whether a subject may use a feature. Returns featureAllowed and, on denial, the cause '
			+ '(INVALID_SUBSCRIPTION, PRODUCT_NOT_ALLOWED or FEATURE_NOT_ALLOWED).',
		inputSchema: { type: 'object', properties: subjectProperties, required: subjectRequired, additionalProperties: false },
	},
	{
		name: 'pmitz_check_limits',
		title: 'Preview usage limits',
		write: false,
		description: 'Previews whether the requested units fit. Returns featureStatus (AVAILABLE, LIMIT_EXCEEDED or '
			+ 'NOT_ALLOWED) and the units that would remain after the action. Nothing is reserved or recorded.',
		inputSchema: {
			type: 'object',
			properties: { ...subjectProperties, units: unitsProperty },
			required: [...subjectRequired, 'units'],
			additionalProperties: false,
		},
	},
	{
		name: 'pmitz_get_remaining_limits',
		title: 'Show remaining usage',
		write: false,
		description: 'Reads the remaining units of each limit of a feature for a subject. For a subscription the '
			+ 'limits of its plan are applied. A negative value means usage is already above the limit.',
		inputSchema: { type: 'object', properties: subjectProperties, required: subjectRequired, additionalProperties: false },
	},
	{
		name: 'pmitz_find_subscription',
		title: 'Find subscription',
		write: false,
		description: 'Reads a subscription: its status, expiration date and plan per product.',
		inputSchema: {
			type: 'object',
			properties: { subscriptionId: { type: 'string', description: 'Subscription ID.' } },
			required: ['subscriptionId'],
			additionalProperties: false,
		},
	},
	{
		name: 'pmitz_create_product',
		title: 'Create product',
		write: true,
		destructive: false,
		description: 'Creates a product with its features, limits and plans. Limits belong to features; a plan lists '
			+ 'the features it includes and may override their limits. Fails with a conflict if the product ID '
			+ 'already exists; there is no update, so changing a product means removing it and creating it again.',
		inputSchema: {
			type: 'object',
			properties: {
				product: productSchema,
			},
			required: ['product'],
			additionalProperties: false,
		},
	},
	{
		name: 'pmitz_remove_product',
		title: 'Remove product',
		write: true,
		destructive: true,
		description: 'Removes a product definition. Every check for that product is refused until it is created '
			+ 'again. Stored usage and subscriptions are kept.',
		inputSchema: {
			type: 'object',
			properties: { productId: { type: 'string', description: 'Product ID to remove.' } },
			required: ['productId'],
			additionalProperties: false,
		},
	},
	{
		name: 'pmitz_create_subscription',
		title: 'Create subscription',
		write: true,
		destructive: false,
		description: 'Creates a subscription and assigns a plan per product. Fails with a conflict if the '
			+ 'subscription ID already exists.',
		inputSchema: {
			type: 'object',
			properties: {
				subscriptionId: { type: 'string', description: 'New subscription ID.' },
				status: { type: 'string', enum: SUBSCRIPTION_STATUSES, description: 'Initial status, usually ACTIVE.' },
				plans: {
					type: 'object',
					description: 'Plan ID per product ID, for example {"reports": "free"}.',
					additionalProperties: { type: 'string' },
				},
				expirationDate: {
					type: 'string',
					description: 'Optional ISO date-time with an offset, for example 2027-01-31T00:00:00Z.',
				},
			},
			required: ['subscriptionId', 'status', 'plans'],
			additionalProperties: false,
		},
	},
	{
		name: 'pmitz_update_subscription_status',
		title: 'Change subscription status',
		write: true,
		destructive: true,
		description: 'Changes the status of a subscription. A status that is not valid, such as SUSPENDED or '
			+ 'CANCELLED, makes every feature check for that subscription fail.',
		inputSchema: {
			type: 'object',
			properties: {
				subscriptionId: { type: 'string', description: 'Subscription ID.' },
				status: { type: 'string', enum: SUBSCRIPTION_STATUSES, description: 'New status.' },
			},
			required: ['subscriptionId', 'status'],
			additionalProperties: false,
		},
	},
	{
		name: 'pmitz_record_usage',
		title: 'Record usage',
		write: true,
		destructive: false,
		description: 'Records consumed units for a subject. Refused when a limit would be exceeded. It writes '
			+ 'to Pmitz directly, so it does not show whether an application records usage itself.',
		inputSchema: {
			type: 'object',
			properties: { ...subjectProperties, units: unitsProperty },
			required: [...subjectRequired, 'units'],
			additionalProperties: false,
		},
	},
	{
		name: 'pmitz_reduce_usage',
		title: 'Reduce recorded usage',
		write: true,
		destructive: true,
		description: 'Subtracts units from the recorded usage of a subject, for example after a seat is freed. '
			+ 'It subtracts; it does not restore an earlier value.',
		inputSchema: {
			type: 'object',
			properties: { ...subjectProperties, units: unitsProperty },
			required: [...subjectRequired, 'units'],
			additionalProperties: false,
		},
	},
];

function toolListing(tool) {
	return {
		name: tool.name,
		title: tool.title,
		description: tool.description,
		inputSchema: tool.inputSchema,
		// The title is repeated inside the annotations because some directories read it there.
		annotations: {
			title: tool.title,
			readOnlyHint: !tool.write,
			destructiveHint: Boolean(tool.write && tool.destructive),
			idempotentHint: !tool.write,
			openWorldHint: false,
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Argument checks
// ---------------------------------------------------------------------------------------------

class ToolError extends Error {}

function requireId(args, name) {
	const value = args[name];
	if (typeof value !== 'string' || value.trim() === '') {
		throw new ToolError(`"${name}" must be a non-empty string.`);
	}
	return value;
}

function requireEnum(args, name, allowed, fallback) {
	const value = args[name] ?? fallback;
	if (!allowed.includes(value)) {
		throw new ToolError(`"${name}" must be one of: ${allowed.join(', ')}.`);
	}
	return value;
}

function requireUnits(args) {
	const units = args.units;
	if (units === null || typeof units !== 'object' || Array.isArray(units) || Object.keys(units).length === 0) {
		throw new ToolError('"units" must be an object with at least one limit ID.');
	}
	for (const [limitId, value] of Object.entries(units)) {
		if (!Number.isInteger(value) || value < 1) {
			throw new ToolError(`"units.${limitId}" must be a positive integer.`);
		}
	}
	return units;
}

// Pmitz ignores a field it does not know and answers a malformed product with a bare HTTP 400, so
// the product is checked here and every problem is named before anything is sent.
function unknownFields(object, allowed, where, problems, hints = {}) {
	for (const field of Object.keys(object)) {
		if (!allowed.includes(field)) {
			problems.push(`${where} has an unknown field "${field}"`
				+ (hints[field] ? `; ${hints[field]}` : `; its fields are ${allowed.join(', ')}`) + '.');
		}
	}
}

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isId(value) {
	return typeof value === 'string' && value.trim() !== '';
}

function limitProblems(limit, where, problems) {
	if (!isObject(limit)) {
		problems.push(`${where} must be an object.`);
		return;
	}
	if (!isId(limit.id)) {
		problems.push(`${where} needs "id", a non-empty string.`);
	}
	if (!LIMIT_TYPES.includes(limit.type)) {
		problems.push(`${where} needs "type", one of: ${LIMIT_TYPES.join(', ')}.`);
		return;
	}
	const amount = limit.type === 'CountLimit' ? 'count' : 'quota';
	const other = limit.type === 'CountLimit' ? 'quota' : 'count';
	const allowed = limit.type === 'CountLimit'
		? ['type', 'id', 'count', 'unit'] : ['type', 'id', 'quota', 'periodicity', 'unit'];
	unknownFields(limit, allowed, where, problems, {
		[other]: `a ${limit.type} takes "${amount}"`,
		period: 'the field is "periodicity"',
		periodicity: 'only a CalendarPeriodRateLimit has a period',
		limitId: 'the field is "id"',
		limit: `the field is "${amount}"`,
		value: `the field is "${amount}"`,
	});
	if (!Number.isInteger(limit[amount]) || limit[amount] < 1) {
		problems.push(`${where} needs "${amount}", a positive integer.`);
	}
	if (limit.type === 'CalendarPeriodRateLimit' && !PERIODICITIES.includes(limit.periodicity)) {
		problems.push(`${where} needs "periodicity", one of: ${PERIODICITIES.join(', ')}.`);
	}
	if (limit.unit !== undefined && typeof limit.unit !== 'string') {
		problems.push(`${where}: "unit" must be a string.`);
	}
}

function productProblems(product) {
	const problems = [];
	unknownFields(product, ['productId', 'features', 'plans'], 'The product', problems);
	if (!isId(product.productId)) {
		problems.push('The product needs "productId", a non-empty string.');
	}
	const featureIds = new Set();
	const limitIds = new Set();
	if (!Array.isArray(product.features)) {
		problems.push('The product needs "features", an array of feature objects.');
	}
	for (const [index, feature] of (Array.isArray(product.features) ? product.features : []).entries()) {
		const where = `features[${index}]`;
		if (!isObject(feature)) {
			problems.push(`${where} must be an object with "featureId" and "limits".`);
			continue;
		}
		unknownFields(feature, ['featureId', 'limits'], where, problems);
		if (!isId(feature.featureId)) {
			problems.push(`${where} needs "featureId", a non-empty string.`);
		}
		else if (featureIds.has(feature.featureId)) {
			problems.push(`${where} repeats the feature ID "${feature.featureId}".`);
		}
		featureIds.add(feature.featureId);
		if (feature.limits !== undefined && !Array.isArray(feature.limits)) {
			problems.push(`${where}: "limits" must be an array of limit objects.`);
		}
		for (const [limitIndex, limit] of (Array.isArray(feature.limits) ? feature.limits : []).entries()) {
			limitProblems(limit, `${where}.limits[${limitIndex}]`, problems);
			if (isObject(limit) && isId(limit.id)) {
				if (limitIds.has(limit.id)) {
					problems.push(`${where}.limits[${limitIndex}] repeats the limit ID "${limit.id}"; `
						+ 'limit IDs are unique within a product.');
				}
				limitIds.add(limit.id);
			}
		}
	}
	if (product.plans !== undefined && !Array.isArray(product.plans)) {
		problems.push('"plans" must be an array of plan objects.');
	}
	const planIds = new Set();
	for (const [index, plan] of (Array.isArray(product.plans) ? product.plans : []).entries()) {
		const where = `plans[${index}]`;
		if (!isObject(plan)) {
			problems.push(`${where} must be an object with "planId" and "includedFeatures".`);
			continue;
		}
		unknownFields(plan, ['planId', 'description', 'includedFeatures', 'limitsOverride'], where, problems, {
			features: 'the field is "includedFeatures", an array of feature IDs',
			limits: 'the field is "limitsOverride"',
			limitOverrides: 'the field is "limitsOverride"',
			limitOverride: 'the field is "limitsOverride"',
		});
		if (!isId(plan.planId)) {
			problems.push(`${where} needs "planId", a non-empty string.`);
		}
		else if (planIds.has(plan.planId)) {
			problems.push(`${where} repeats the plan ID "${plan.planId}".`);
		}
		planIds.add(plan.planId);
		if (plan.description !== undefined && typeof plan.description !== 'string') {
			problems.push(`${where}: "description" must be a string.`);
		}
		if (!Array.isArray(plan.includedFeatures)) {
			problems.push(`${where} needs "includedFeatures", an array of feature IDs (empty for none).`);
		}
		for (const featureId of (Array.isArray(plan.includedFeatures) ? plan.includedFeatures : [])) {
			if (typeof featureId !== 'string') {
				problems.push(`${where}: "includedFeatures" holds feature IDs as strings, not objects.`);
			}
			else if (!featureIds.has(featureId)) {
				problems.push(`${where} includes "${featureId}", which is not a feature of this product.`);
			}
		}
		if (plan.limitsOverride !== undefined && !Array.isArray(plan.limitsOverride)) {
			problems.push(`${where}: "limitsOverride" must be an array of limit objects.`);
		}
		for (const [limitIndex, limit] of (Array.isArray(plan.limitsOverride) ? plan.limitsOverride : []).entries()) {
			limitProblems(limit, `${where}.limitsOverride[${limitIndex}]`, problems);
			if (isObject(limit) && isId(limit.id) && !limitIds.has(limit.id)) {
				problems.push(`${where}.limitsOverride[${limitIndex}] overrides "${limit.id}", `
					+ 'which is not the id of a limit of a feature of this product.');
			}
		}
	}
	return problems;
}

function requireProduct(args) {
	const product = args.product;
	if (!isObject(product)) {
		throw new ToolError('"product" must be one product object, not an array. Example: ' + PRODUCT_EXAMPLE);
	}
	const problems = productProblems(product);
	if (problems.length > 0) {
		throw new ToolError('The product was not sent to Pmitz. ' + problems.slice(0, 12).join(' ')
			+ ' Example of a valid product: ' + PRODUCT_EXAMPLE);
	}
	return product;
}

function subjectPath(args, operation) {
	const groupType = requireEnum(args, 'groupType', GROUP_TYPES, 'subscriptions');
	const segments = [groupType, requireId(args, 'groupId'), operation, requireId(args, 'productId'),
		requireId(args, 'featureId')];
	return '/' + segments.map(encodeURIComponent).join('/');
}

// ---------------------------------------------------------------------------------------------
// REST calls
// ---------------------------------------------------------------------------------------------

// Sends one request to the configured Pmitz server and returns { status, body }.
function createRestTransport(config) {
	return async function callPmitz(method, path, body) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const headers = { 'X-Api-Key': config.apiKey };
			if (body !== undefined) {
				headers['Content-Type'] = 'application/json';
			}
			const response = await fetch(config.baseUrl + path, {
				method,
				headers,
				body: (body === undefined) ? undefined : JSON.stringify(body),
				signal: controller.signal,
				redirect: 'error',
			});
			const text = await response.text();
			let parsed = null;
			if (text) {
				try {
					parsed = JSON.parse(text);
				}
				catch {
					parsed = text.slice(0, 2000);
				}
			}
			return { status: response.status, body: parsed };
		}
		catch (error) {
			const reason = (error?.name === 'AbortError')
				? `no answer within ${REQUEST_TIMEOUT_MS / 1000} seconds`
				: (error?.cause?.code ?? error?.message ?? 'request failed');
			throw new ToolError(`Could not reach the Pmitz server at ${config.baseUrl}: ${reason}.`);
		}
		finally {
			clearTimeout(timer);
		}
	};
}

// ---------------------------------------------------------------------------------------------
// Toolset
// ---------------------------------------------------------------------------------------------

// Builds the tools for one Pmitz server. The context supplies how to reach it:
//   server            label shown in results, normally the base URL
//   callPmitz         async (method, path, body) => ({ status, body })
//   connectionStatus  async () => object, the answer of pmitz_connection_status
//   readOnly          true to offer only the tools that read
//   problems          configuration problems; when not empty every other tool is refused
//   omit              tool names to leave out
export function createToolset(context) {
	const omitted = new Set(context.omit ?? []);
	const problems = context.problems ?? [];
	const callPmitz = context.callPmitz;

	function outcome(response, meanings) {
		const meaning = meanings[response.status]
			?? ((response.status === 401 || response.status === 403)
				? 'The Pmitz server rejected the API key.'
				: `Unexpected HTTP ${response.status} from the Pmitz server.`);
		return {
			ok: response.status >= 200 && response.status < 300,
			server: context.server,
			httpStatus: response.status,
			meaning,
			result: response.body,
		};
	}

	const HANDLERS = {
		async pmitz_connection_status() {
			return context.connectionStatus();
		},

		async pmitz_verify_entitlement(args) {
			const response = await callPmitz('GET', subjectPath(args, 'subscription-check'));
			return outcome(response, { 200: 'Entitlement decision returned. Read featureAllowed.' });
		},

		async pmitz_check_limits(args) {
			const path = subjectPath(args, 'limits-check');
			const response = await callPmitz('POST', path, requireUnits(args));
			return outcome(response, { 200: 'Preview returned. Read featureStatus; nothing was recorded.' });
		},

		async pmitz_get_remaining_limits(args) {
			const response = await callPmitz('GET', subjectPath(args, 'usage'));
			const limitIds = Object.keys(response.body?.remainingUsageUnits ?? {});
			const groupType = args.groupType ?? 'subscriptions';
			if (response.status !== 200 || groupType !== 'subscriptions' || limitIds.length === 0) {
				return outcome(response, { 200: 'Current status and remaining units returned.' });
			}
			// In Pmitz 0.10.0 the usage endpoint ignores the subscription's plan and answers with the
			// feature's default limits. The preview endpoint applies the plan, so the current values are
			// derived from a preview of one unit per limit, which records nothing.
			const oneUnitEach = Object.fromEntries(limitIds.map((limitId) => [limitId, 1]));
			const preview = await callPmitz('POST', subjectPath(args, 'limits-check'), oneUnitEach);
			const afterOneUnit = preview.body?.remainingUsageUnits;
			if (preview.status !== 200 || !afterOneUnit || limitIds.some((id) => !Number.isFinite(afterOneUnit[id]))) {
				return outcome(preview, { 200: 'The Pmitz server did not return the remaining units.' });
			}
			const remaining = Object.fromEntries(limitIds.map((limitId) => [limitId, afterOneUnit[limitId] + 1]));
			const values = Object.values(remaining);
			response.body = {
				featureStatus: values.some((value) => value < 0) ? 'LIMIT_EXCEEDED' : 'AVAILABLE',
				remainingUsageUnits: remaining,
				limitReached: values.some((value) => value <= 0),
			};
			return outcome(response, { 200: 'Current remaining units, with the limits of the subscription\'s plan applied.' });
		},

		async pmitz_find_subscription(args) {
			const path = '/subscriptions/' + encodeURIComponent(requireId(args, 'subscriptionId'));
			const response = await callPmitz('GET', path);
			return outcome(response, { 200: 'Subscription found.', 404: 'No subscription has this ID.' });
		},

		async pmitz_create_product(args) {
			const product = requireProduct(args);
			const response = await callPmitz('POST', '/products', product);
			return outcome(response, {
				200: 'Product created.',
				400: 'Pmitz rejected the product as malformed. Example of a valid product: ' + PRODUCT_EXAMPLE,
				409: 'A product with this ID already exists. It was left unchanged.',
			});
		},

		async pmitz_remove_product(args) {
			const path = '/products/' + encodeURIComponent(requireId(args, 'productId'));
			const response = await callPmitz('DELETE', path);
			return outcome(response, { 200: 'Product removed.', 404: 'No product has this ID.' });
		},

		async pmitz_create_subscription(args) {
			const plans = args.plans;
			if (plans === null || typeof plans !== 'object' || Array.isArray(plans)
					|| Object.values(plans).some((planId) => typeof planId !== 'string' || planId === '')) {
				throw new ToolError('"plans" must be an object that maps product IDs to plan IDs.');
			}
			const subscription = {
				subscriptionId: requireId(args, 'subscriptionId'),
				status: requireEnum(args, 'status', SUBSCRIPTION_STATUSES),
				plans,
			};
			if (args.expirationDate !== undefined) {
				subscription.expirationDate = requireId(args, 'expirationDate');
			}
			const response = await callPmitz('POST', '/subscriptions', subscription);
			return outcome(response, {
				200: 'Subscription created.',
				409: 'A subscription with this ID already exists. It was left unchanged.',
			});
		},

		async pmitz_update_subscription_status(args) {
			const path = '/subscriptions/' + encodeURIComponent(requireId(args, 'subscriptionId')) + '/status';
			const body = { status: requireEnum(args, 'status', SUBSCRIPTION_STATUSES) };
			const response = await callPmitz('PATCH', path, body);
			return outcome(response, { 200: 'Status updated.', 404: 'No subscription has this ID.' });
		},

		async pmitz_record_usage(args) {
			const body = { units: requireUnits(args), reduceUnits: false };
			const response = await callPmitz('POST', subjectPath(args, 'usage'), body);
			return outcome(response, {
				200: 'Usage recorded.',
				422: 'Refused: a limit would be exceeded. Nothing was recorded.',
				500: 'The server failed. In Pmitz 0.10.0 this is also the answer when the subject is not entitled '
					+ 'to the feature; check with pmitz_verify_entitlement.',
			});
		},

		async pmitz_reduce_usage(args) {
			const body = { units: requireUnits(args), reduceUnits: true };
			const response = await callPmitz('POST', subjectPath(args, 'usage'), body);
			return outcome(response, {
				200: 'Usage reduced.',
				500: 'The server failed. In Pmitz 0.10.0 this is also the answer when the subject is not entitled '
					+ 'to the feature; check with pmitz_verify_entitlement.',
			});
		},
	};

	// In read-only mode the write tools are hidden, and refused again when a call is dispatched.
	function listTools() {
		return TOOLS.filter((tool) => !omitted.has(tool.name) && (!tool.write || !context.readOnly)).map(toolListing);
	}

	async function callTool(name, args) {
		const tool = TOOLS.find((candidate) => candidate.name === name && !omitted.has(candidate.name));
		if (!tool) {
			throw new ToolError(`Unknown tool: ${name}.`);
		}
		if (tool.write && context.readOnly) {
			throw new ToolError(context.readOnlyMessage ?? 'This MCP server is in read-only mode. A person has to turn '
				+ 'that off by unsetting PMITZ_MCP_READ_ONLY and restarting it.');
		}
		if (name !== 'pmitz_connection_status' && problems.length > 0) {
			throw new ToolError('This MCP server is not configured: ' + problems.join(' '));
		}
		if (args === null || typeof args !== 'object' || Array.isArray(args)) {
			throw new ToolError('Tool arguments must be an object.');
		}
		return HANDLERS[name](args);
	}

	return { listTools, callTool };
}

// The toolset for the server named in the environment: what the stdio MCP server offers.
function createLocalToolset(config) {
	return createToolset({
		server: config.baseUrl,
		callPmitz: createRestTransport(config),
		readOnly: config.readOnly,
		problems: config.problems,
		async connectionStatus() {
			const status = {
				server: config.baseUrl,
				apiKeyConfigured: Boolean(config.apiKey),
				readOnly: config.readOnly,
				configurationProblems: config.problems,
			};
			if (config.readOnly) {
				status.readOnlyNote = 'Read-only mode is on (PMITZ_MCP_READ_ONLY). Only the tools that read are offered.';
			}
			if (config.problems.length === 0) {
				try {
					const response = await fetch(config.baseUrl + '/actuator/health', {
						signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
						redirect: 'error',
					});
					status.reachable = response.ok;
					status.healthHttpStatus = response.status;
				}
				catch (error) {
					status.reachable = false;
					status.reachError = error?.cause?.code ?? error?.message ?? 'request failed';
				}
			}
			return status;
		},
	});
}

export { ToolError, SERVER_VERSION, SUBSCRIPTION_STATUSES, GROUP_TYPES };

// ---------------------------------------------------------------------------------------------
// MCP protocol (only when this file is run as a program)
// ---------------------------------------------------------------------------------------------

function toolResult(value, isError) {
	const text = (typeof value === 'string') ? value : JSON.stringify(value, null, 2);
	return { content: [{ type: 'text', text }], isError };
}

// Answers one JSON-RPC message with the given toolset. Returns the response, or null for a notification.
async function answer(message, toolset) {
	const { id, method, params } = message;
	const isRequest = id !== undefined && id !== null;
	const result = (value) => (isRequest ? { jsonrpc: '2.0', id, result: value } : null);

	switch (method) {
		case 'initialize': {
			const requested = params?.protocolVersion;
			const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
				? requested
				: SUPPORTED_PROTOCOL_VERSIONS[0];
			return result({
				protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
				instructions: 'Tools for one Pmitz server chosen in the settings of this MCP server. Call '
					+ 'pmitz_connection_status first to see which server it is. The tools that change the server '
					+ 'act on real data: confirm with the user before using them.',
			});
		}
		case 'ping':
			return result({});
		case 'tools/list':
			return result({ tools: toolset.listTools() });
		case 'tools/call': {
			try {
				const outcome = await toolset.callTool(params?.name, params?.arguments ?? {});
				return result(toolResult(outcome, outcome?.ok === false));
			}
			catch (error) {
				if (error instanceof ToolError) {
					return result(toolResult(error.message, true));
				}
				process.stderr.write(`pmitz-mcp: unexpected error in ${params?.name}: ${error?.message}\n`);
				return result(toolResult('This MCP server hit an unexpected error.', true));
			}
		}
		default:
			return isRequest ? { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } } : null;
	}
}

function isMessage(message) {
	return message !== null && typeof message === 'object' && typeof message.method === 'string';
}

const PARSE_ERROR = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };

// Over stdio: one JSON message per line, started by the assistant.
function startStdio() {
	const toolset = createLocalToolset(loadConfig());
	const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
	const pending = new Set();
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

	lines.on('line', (line) => {
		if (line.trim() === '') {
			return;
		}
		let message;
		try {
			message = JSON.parse(line);
		}
		catch {
			send(PARSE_ERROR);
			return;
		}
		if (!isMessage(message)) {
			// Responses to requests this server never sends, or malformed input: nothing to do.
			return;
		}
		const task = answer(message, toolset).then((response) => response && send(response)).finally(() => pending.delete(task));
		pending.add(task);
	});

	lines.on('close', async () => {
		await Promise.allSettled([...pending]);
		process.exit(0);
	});
}

// Over HTTP: started by a person next to their Pmitz server. The assistant sends the API key with each
// request, so this process keeps no key. It listens on this machine only unless PMITZ_MCP_HOST says otherwise.
const HTTP_BODY_LIMIT = 1024 * 1024;
const LOCAL_ORIGINS = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function keyOf(request) {
	const bearer = /^Bearer\s+(.+)$/i.exec(String(request.headers.authorization ?? ''));
	const key = String(request.headers['x-api-key'] ?? bearer?.[1] ?? '').trim();
	return key.startsWith('${') ? '' : key;
}

function startHttp() {
	const port = Number(readSetting('PMITZ_MCP_PORT') || 8090);
	const host = readSetting('PMITZ_MCP_HOST') || '127.0.0.1';
	const sendJson = (response, status, body) => {
		response.writeHead(status, { 'content-type': 'application/json' });
		response.end(body === undefined ? '' : JSON.stringify(body));
	};

	const server = createServer(async (request, response) => {
		const path = new URL(request.url ?? '/', 'http://localhost').pathname;
		if (path === '/health') {
			sendJson(response, 200, { ok: true, version: SERVER_VERSION });
			return;
		}
		if (path !== '/mcp') {
			sendJson(response, 404, { error: 'The MCP address of this server is /mcp.' });
			return;
		}
		// A web page in a browser must not be able to reach a server on this machine.
		if (request.headers.origin && !LOCAL_ORIGINS.test(request.headers.origin)) {
			sendJson(response, 403, { error: 'Requests from this origin are refused.' });
			return;
		}
		if (request.method !== 'POST') {
			response.writeHead(405, { allow: 'POST' });
			response.end();
			return;
		}
		let text = '';
		for await (const chunk of request) {
			text += chunk;
			if (text.length > HTTP_BODY_LIMIT) {
				sendJson(response, 413, { error: 'The request is too large.' });
				return;
			}
		}
		let message;
		try {
			message = JSON.parse(text);
		}
		catch {
			sendJson(response, 400, PARSE_ERROR);
			return;
		}
		if (!isMessage(message)) {
			response.writeHead(202);
			response.end();
			return;
		}
		const reply = await answer(message, createLocalToolset(loadConfig(keyOf(request))));
		if (reply === null) {
			response.writeHead(202);
			response.end();
			return;
		}
		sendJson(response, 200, reply);
	});

	server.listen(port, host, () => {
		process.stderr.write(`pmitz-mcp ${SERVER_VERSION} listening on http://${host}:${server.address().port}/mcp\n`);
	});
	for (const signal of ['SIGINT', 'SIGTERM']) {
		process.on(signal, () => server.close(() => process.exit(0)));
	}
}

function runAsProgram() {
	try {
		return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
	}
	catch {
		return false;
	}
}

if (runAsProgram()) {
	if (process.argv.includes('--http')) {
		startHttp();
	}
	else {
		startStdio();
	}
}
