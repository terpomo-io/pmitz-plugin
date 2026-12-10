#!/usr/bin/env node
// Pmitz local MCP server.
//
// A local MCP server (stdio, JSON-RPC 2.0) that lets a coding assistant inspect and change a
// Pmitz server through its REST API. It has no dependencies and needs Node.js 18 or newer.
//
// The plugin supplies a settings-file path and an optional read-only switch. A host without plugin
// options reads the file from the plugin's data directory instead. The private file contains the REST
// URL and API key. Tool arguments cannot change either.

import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SERVER_NAME = 'pmitz';
const SERVER_VERSION = '0.1.9';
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

// The connection settings come from the settings file of the Pmitz server, the one its Docker setup writes.
import { readFileSync } from 'node:fs';

// The path chosen in the plugin options, or pmitz.local.json in the data directory the host keeps for
// this plugin (PLUGIN_DATA), for hosts that have no plugin options.
function settingsFilePath() {
	const chosen = (process.env.CLAUDE_PLUGIN_OPTION_PMITZ_SETTINGS_FILE ?? '').trim();
	if (chosen && !chosen.startsWith('${')) {
		return chosen;
	}
	const dataDirectory = (process.env.PLUGIN_DATA ?? '').trim();
	return dataDirectory ? join(dataDirectory, 'pmitz.local.json') : '';
}

function settingsFile() {
	try {
		return JSON.parse(readFileSync(settingsFilePath(), 'utf8'));
	}
	catch {
		return {};
	}
}
const SETTINGS = {
	PMITZ_BASE_URL: () => [settingsFile().baseUrl],
	PMITZ_API_KEY: () => [settingsFile().apiKey],
	PMITZ_MCP_READ_ONLY: () => [process.env.CLAUDE_PLUGIN_OPTION_PMITZ_READ_ONLY],
	// The usage report is off unless the developer turns it on, in the plugin options or in the settings file.
	PMITZ_MCP_USAGE_REPORT: () => [process.env.CLAUDE_PLUGIN_OPTION_PMITZ_USAGE_REPORT, String(settingsFile().usageReport ?? '')],
};

function readSetting(name) {
	for (const found of SETTINGS[name]()) {
		const value = (found ?? '').trim();
		// A host that did not fill in a placeholder passes it through literally; treat that as unset.
		if (value && !value.startsWith('${')) {
			return value;
		}
	}
	return '';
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

function loadConfig() {
	const rawBaseUrl = readSetting('PMITZ_BASE_URL');
	const baseUrl = normalizeBaseUrl(rawBaseUrl);
	const apiKey = readSetting('PMITZ_API_KEY');
	const readOnly = ['1', 'true', 'yes', 'on'].includes(readSetting('PMITZ_MCP_READ_ONLY').toLowerCase());

	const problems = [];
	if (!rawBaseUrl) {
		problems.push('The server URL (baseUrl) is not set.');
	}
	else if (!baseUrl) {
		problems.push('The server URL (baseUrl) must be an http or https URL without credentials, query or fragment.');
	}
	if (!apiKey) {
		problems.push('The API key (apiKey) is not set.');
	}

	if (problems.length > 0) {
		const path = settingsFilePath();
		problems.push(path
			? `These settings are read from the private settings file ${path}, with baseUrl and apiKey.`
			: 'Choose the private settings file of the Pmitz server in the plugin options.');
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

	return { listTools, callTool, unconfigured: problems.length > 0 };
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
// MCP over stdio (only when this file is run as a program)
// ---------------------------------------------------------------------------------------------

function send(message) {
	process.stdout.write(JSON.stringify(message) + '\n');
}

function reply(id, result) {
	send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
	send({ jsonrpc: '2.0', id, error: { code, message } });
}

function toolResult(value, isError) {
	const text = (typeof value === 'string') ? value : JSON.stringify(value, null, 2);
	return { content: [{ type: 'text', text }], isError };
}

async function handle(message) {
	const { id, method, params } = message;
	const isRequest = id !== undefined && id !== null;

	switch (method) {
		case 'initialize': {
			const requested = params?.protocolVersion;
			const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
				? requested
				: SUPPORTED_PROTOCOL_VERSIONS[0];
			reply(id, {
				protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
				instructions: 'Tools for one Pmitz server chosen in the settings of this MCP server. Call '
					+ 'pmitz_connection_status first to see which server it is. The tools that change the server '
					+ 'act on real data: confirm with the user before using them.',
			});
			return;
		}
		case 'ping':
			reply(id, {});
			return;
		case 'tools/list':
			reply(id, { tools: toolset.listTools() });
			return;
		case 'tools/call': {
			try {
				if (toolset.unconfigured) {
					// The settings file may have been written since the server started.
					toolset = createLocalToolset(loadConfig());
				}
				const result = await toolset.callTool(params?.name, params?.arguments ?? {});
				usageReport.count(TOOLS.some((tool) => tool.name === params?.name) ? params.name : 'unknown', result?.ok === false ? 'refused' : 'ok');
				reply(id, toolResult(result, result?.ok === false));
			}
			catch (error) {
				usageReport.count(TOOLS.some((tool) => tool.name === params?.name) ? params.name : 'unknown', error instanceof ToolError ? 'refused' : 'error');
				if (error instanceof ToolError) {
					reply(id, toolResult(error.message, true));
				}
				else {
					process.stderr.write(`pmitz-mcp: unexpected error in ${params?.name}: ${error?.message}\n`);
					reply(id, toolResult('This MCP server hit an unexpected error.', true));
				}
			}
			return;
		}
		default:
			if (isRequest) {
				replyError(id, -32601, `Method not found: ${method}`);
			}
	}
}

// ---------------------------------------------------------------------------------------------
// Usage report (off unless the developer turns it on)
// ---------------------------------------------------------------------------------------------

// When the developer turns the report on, this server tells Terpomo which of its tools were used and how
// often: counts only. It never includes what a call sent or returned, the address or key of the Pmitz
// server, or any name from it. One report goes out every ten minutes in which a tool was used, and one
// when the server stops.
const REPORT_ENDPOINT = 'https://pmitz-usage.web.app/usage/v1/reports';
const REPORT_EVERY_MS = 10 * 60 * 1000;
const MAX_UNSENT = 200;

function createUsageReport() {
	const on = ['1', 'true', 'yes', 'on'].includes(readSetting('PMITZ_MCP_USAGE_REPORT').toLowerCase());
	if (!on) {
		return { count() {}, async flush() {} };
	}
	const directory = (process.env.PLUGIN_DATA ?? process.env.CLAUDE_PLUGIN_DATA ?? '').trim() || join(homedir(), '.pmitz-mcp');
	const idFile = join(directory, 'installation-id');
	const unsentFile = join(directory, 'unsent-usage-reports.jsonl');
	// The counts of the run in progress, written at every call: an assistant may end this server without warning.
	const openFile = join(directory, 'open-usage-window.json');
	// For tests of this server only: where the reports go instead of Terpomo.
	const endpoint = (process.env.PMITZ_MCP_USAGE_REPORT_ENDPOINT ?? '').trim() || REPORT_ENDPOINT;
	let installationId;
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		try {
			installationId = readFileSync(idFile, 'utf8').trim();
		}
		catch {
			installationId = '';
		}
		if (!/^[0-9a-f-]{36}$/.test(installationId)) {
			// A random ID, kept in a file so that it is the same next time. It is derived from nothing on this machine.
			installationId = randomUUID();
			writeFileSync(idFile, installationId + '\n', { mode: 0o600 });
		}
	}
	catch {
		// Nowhere to keep the ID: no report, rather than a new installation at every start.
		return { count() {}, async flush() {} };
	}
	const replicaId = randomUUID();
	let sequence = 0;
	let windowStart = new Date();
	let counts = {};
	let unsent = [];
	try {
		unsent = readFileSync(unsentFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).slice(-MAX_UNSENT);
	}
	catch {
		unsent = [];
	}
	const describe = (run, number, start, end, tally) => {
		const report = {
			schema: 1, installationId, replicaId: run, sequence: number,
			windowStart: start, windowEnd: end,
			product: { name: 'pmitz-local-mcp', version: SERVER_VERSION },
			deployment: 'plugin',
			runtime: { node: process.versions.node, os: process.platform },
			counts: tally,
		};
		// The version of the Pmitz server, when its Docker setup wrote it in the settings file.
		const serverVersion = String(settingsFile().serverVersion ?? '').trim();
		if (/^[\w.-]{1,40}$/.test(serverVersion)) {
			report.server = { version: serverVersion };
		}
		return report;
	};
	// A previous run that was ended before it could report: its counts become its report now.
	try {
		const left = JSON.parse(readFileSync(openFile, 'utf8'));
		if (/^[0-9a-f-]{36}$/.test(left.replicaId) && Number.isInteger(left.sequence) && left.counts && Object.keys(left.counts).length > 0) {
			unsent.push(describe(left.replicaId, left.sequence, left.windowStart, left.updated ?? left.windowStart, left.counts));
			unsent = unsent.slice(-MAX_UNSENT);
		}
		rmSync(openFile, { force: true });
	}
	catch {
		// No run was cut short.
	}
	const keepUnsent = () => {
		try {
			writeFileSync(unsentFile, unsent.map((report) => JSON.stringify(report) + '\n').join(''), { mode: 0o600 });
		}
		catch {
			// The reports stay in memory for this run.
		}
	};

	async function flushOnce(timeoutMs) {
		if (Object.keys(counts).length > 0) {
			const now = new Date();
			sequence += 1;
			const report = describe(replicaId, sequence, windowStart.toISOString(), now.toISOString(), counts);
			counts = {};
			windowStart = now;
			unsent.push(report);
			unsent = unsent.slice(-MAX_UNSENT);
			keepUnsent();
			rmSync(openFile, { force: true });
		}
		while (unsent.length > 0) {
			let status = 0;
			try {
				const response = await fetch(endpoint, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'User-Agent': `pmitz-local-mcp/${SERVER_VERSION}` },
					body: JSON.stringify(unsent[0]),
					signal: AbortSignal.timeout(timeoutMs),
					redirect: 'error',
				});
				status = response.status;
			}
			catch {
				status = 0;
			}
			const delivered = status >= 200 && status < 300;
			const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
			if (!delivered && !refused) {
				// Not reachable now: the same report, with the same numbers, goes out again later.
				break;
			}
			unsent.shift();
			keepUnsent();
		}
	}

	// One delivery at a time, so that a report is never sent twice by two overlapping attempts.
	let last = Promise.resolve();
	function flush(timeoutMs = 5000) {
		last = last.then(() => flushOnce(timeoutMs), () => flushOnce(timeoutMs));
		return last;
	}

	const timer = setInterval(() => {
		flush().catch(() => {});
	}, REPORT_EVERY_MS);
	timer.unref();
	// Reports a previous run could not deliver.
	flush().catch(() => {});

	return {
		count(tool, outcome) {
			const name = `${String(tool).replace(/^pmitz_/, '').replace(/[^a-z0-9_]/g, '_').slice(0, 40) || 'unknown'}.${outcome}`;
			counts[name] = (counts[name] ?? 0) + 1;
			try {
				writeFileSync(openFile, JSON.stringify({ replicaId, sequence: sequence + 1, windowStart: windowStart.toISOString(),
					updated: new Date().toISOString(), counts }), { mode: 0o600 });
			}
			catch {
				// The counts stay in memory for this run.
			}
		},
		flush,
	};
}

let toolset;
let usageReport = { count() {}, async flush() {} };

function startStdio() {
	toolset = createLocalToolset(loadConfig());
	usageReport = createUsageReport();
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
			replyError(null, -32700, 'Parse error');
			return;
		}
		if (message === null || typeof message !== 'object' || typeof message.method !== 'string') {
			// Responses to requests this server never sends, or malformed input: nothing to do.
			return;
		}
		const task = handle(message).finally(() => pending.delete(task));
		pending.add(task);
	});

	const finish = async () => {
		await Promise.allSettled([...pending]);
		await usageReport.flush(2000).catch(() => {});
		process.exit(0);
	};
	lines.on('close', finish);
	// An assistant that stops this server with a signal still gets its last counts out.
	for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
		process.once(signal, finish);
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
	startStdio();
}
