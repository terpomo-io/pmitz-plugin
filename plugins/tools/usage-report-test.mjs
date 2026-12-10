// Tests the opt-in usage report of the local MCP server against a running Pmitz server and a receiver that
// this test starts itself. Nothing is sent to Terpomo.
//   PMITZ_BASE_URL=http://127.0.0.1:8080 PMITZ_API_KEY=... node plugins/tools/usage-report-test.mjs
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverFile = join(dirname(fileURLToPath(import.meta.url)), '..', 'pmitz', 'server', 'pmitz-mcp.mjs');
const BASE = process.env.PMITZ_BASE_URL;
const KEY = process.env.PMITZ_API_KEY;
if (!BASE || !KEY) {
	console.error('Set PMITZ_BASE_URL and PMITZ_API_KEY to a disposable Pmitz server.');
	process.exit(2);
}

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${ok ? '' : detail}`);
	ok ? passed += 1 : failed += 1;
}

// The receiver: keeps what it gets, and can be told to fail.
const received = [];
let failNext = 0;
const receiver = http.createServer((request, response) => {
	let body = '';
	request.on('data', (chunk) => { body += chunk; });
	request.on('end', () => {
		if (failNext > 0) {
			failNext -= 1;
			response.writeHead(503);
			response.end();
			return;
		}
		received.push({ body: JSON.parse(body), raw: body, agent: request.headers['user-agent'] });
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end('{"ok":true}');
	});
});
await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${receiver.address().port}/usage/v1/reports`;

const data = mkdtempSync(join(tmpdir(), 'pmitz-report-'));
const settings = join(data, 'pmitz.local.json');
const SUBSCRIPTION = 'customer-jane-4711';

function start(env) {
	const child = spawn(process.execPath, [serverFile], {
		env: { PATH: process.env.PATH, HOME: data, CLAUDE_PLUGIN_OPTION_PMITZ_SETTINGS_FILE: settings, PLUGIN_DATA: join(data, 'plugin-data'),
			PMITZ_MCP_USAGE_REPORT_ENDPOINT: endpoint, ...env },
		stdio: ['pipe', 'pipe', 'inherit'],
	});
	let buffer = '';
	const waiting = new Map();
	let next = 0;
	child.stdout.on('data', (chunk) => {
		buffer += chunk;
		let index;
		while ((index = buffer.indexOf('\n')) >= 0) {
			const message = JSON.parse(buffer.slice(0, index));
			buffer = buffer.slice(index + 1);
			waiting.get(message.id)?.(message);
		}
	});
	const rpc = (method, params) => new Promise((resolve) => {
		next += 1;
		waiting.set(next, resolve);
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
	});
	return {
		call: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
		init: () => rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'report-test', version: '0' } }),
		stop: () => new Promise((resolve) => {
			child.on('exit', resolve);
			child.stdin.end();
		}),
		end: (signal) => new Promise((resolve) => {
			child.on('exit', resolve);
			child.kill(signal);
		}),
	};
}

async function session(env, calls) {
	const server = start(env);
	await server.init();
	for (const [name, args] of calls) {
		await server.call(name, args);
	}
	await server.stop();
}

const someCalls = [
	['pmitz_connection_status'],
	['pmitz_find_subscription', { subscriptionId: SUBSCRIPTION }],
	['pmitz_find_subscription', { subscriptionId: SUBSCRIPTION }],
	['pmitz_no_such_tool'],
];

console.log('1. Off by default');
writeFileSync(settings, JSON.stringify({ baseUrl: BASE, apiKey: KEY, serverVersion: '0.10.0' }), { mode: 0o600 });
await session({}, someCalls);
check('nothing is sent', received.length === 0, `(${received.length} sent)`);
check('no installation ID is created', !existsSync(join(data, 'plugin-data', 'installation-id')));

console.log('2. On, from the plugin option');
await session({ CLAUDE_PLUGIN_OPTION_PMITZ_USAGE_REPORT: 'true' }, someCalls);
check('one report is sent when the server stops', received.length === 1, `(${received.length})`);
const first = received[0]?.body ?? {};
check('counts are per tool and outcome', first.counts?.['connection_status.ok'] === 1 && first.counts?.['find_subscription.refused'] === 2 && first.counts?.['unknown.refused'] === 1, JSON.stringify(first.counts));
check('product, deployment and runtime are named', first.product?.name === 'pmitz-local-mcp' && first.deployment === 'plugin' && Boolean(first.runtime?.node));
check('the Pmitz server version comes from the settings file', first.server?.version === '0.10.0');
check('the report carries no address, key or identifier', !received[0].raw.includes(new URL(BASE).host) && !received[0].raw.includes(KEY) && !received[0].raw.includes(SUBSCRIPTION) && !received[0].raw.includes(data));
const installation = readFileSync(join(data, 'plugin-data', 'installation-id'), 'utf8').trim();
check('the installation ID is random and kept in the plugin data directory', /^[0-9a-f-]{36}$/.test(installation) && first.installationId === installation);

console.log('3. A restart keeps the installation ID and starts a new run');
await session({ CLAUDE_PLUGIN_OPTION_PMITZ_USAGE_REPORT: 'true' }, [['pmitz_connection_status']]);
const second = received[1]?.body ?? {};
check('same installation, new run', second.installationId === installation && second.replicaId !== first.replicaId && second.sequence === 1);
check('only the new calls are in the new report', JSON.stringify(second.counts) === '{"connection_status.ok":1}', JSON.stringify(second.counts));

console.log('4. A failed delivery is retried with the same report, once');
failNext = 5;
await session({ CLAUDE_PLUGIN_OPTION_PMITZ_USAGE_REPORT: 'true' }, [['pmitz_find_subscription', { subscriptionId: SUBSCRIPTION }]]);
check('nothing was delivered while the receiver failed', received.length === 2, `(${received.length})`);
failNext = 0;
await session({ CLAUDE_PLUGIN_OPTION_PMITZ_USAGE_REPORT: 'true' }, []);
await new Promise((resolve) => setTimeout(resolve, 500));
check('the kept report is delivered by the next run', received.length === 3, `(${received.length})`);
const third = received[2]?.body ?? {};
check('it is the same report: same run, same number, same counts', third.installationId === installation && third.sequence === 1
	&& third.replicaId !== second.replicaId && JSON.stringify(third.counts) === '{"find_subscription.refused":1}', JSON.stringify(third));
await session({ CLAUDE_PLUGIN_OPTION_PMITZ_USAGE_REPORT: 'true' }, []);
check('and it is not sent again', received.length === 3, `(${received.length})`);

console.log('5. On, from the settings file (for assistants without plugin options)');
writeFileSync(settings, JSON.stringify({ baseUrl: BASE, apiKey: KEY, usageReport: true }), { mode: 0o600 });
await session({}, [['pmitz_connection_status']]);
check('a report is sent', received.length === 4, `(${received.length})`);
check('without a server version when the file gives none', received[3]?.body?.server === undefined);

console.log('6. An assistant that ends the server without closing it');
{
	const before = received.length;
	const server = start({});
	await server.init();
	await server.call('pmitz_connection_status');
	await server.end('SIGTERM');
	check('stopped by a signal: the report still goes out', received.length === before + 1 && received.at(-1).body.counts['connection_status.ok'] === 1, `(${received.length - before})`);
	const killed = start({});
	await killed.init();
	await killed.call('pmitz_connection_status');
	await killed.call('pmitz_connection_status');
	await killed.end('SIGKILL');
	check('killed outright: nothing could be sent', received.length === before + 1, `(${received.length - before})`);
	await session({}, []);
	await new Promise((resolve) => setTimeout(resolve, 500));
	check('the next run delivers the killed run\'s counts', received.length === before + 2 && received.at(-1).body.counts['connection_status.ok'] === 2, JSON.stringify(received.at(-1)?.body?.counts));
	await session({}, []);
	check('once', received.length === before + 2, `(${received.length - before})`);
}

const total = received.reduce((sum, item) => sum + Object.values(item.body.counts).reduce((a, b) => a + b, 0), 0);
check('all calls made with the report on are counted exactly once', total === 4 + 1 + 1 + 1 + 1 + 2, `(${total})`);

receiver.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
