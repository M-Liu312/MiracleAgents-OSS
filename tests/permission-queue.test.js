'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PermissionService, PermissionError } = require('../src/main/permissions/permission-service');

function setup(t, timeout =5000) {
 const service = new PermissionService({
 store: { get: () => ({ level: 'scoped', folders: [], commandAccess: 'ask', mcpAccess: 'ask' }) },
 sandboxDir: __dirname,
 requestTimeoutMs: timeout
 });
 t.after(() => service.cancelAll('测试结束'));
 return service;
}

function enqueue(service, runId, agentId, overrides = {}) {
 const promise = service.requestDecision({
 kind: 'file',
 operation: 'write',
 requiredAccess: 'write',
 targetPath: path.join(__dirname, 'queue-fixture', agentId + '.txt'),
 suggestedRoot: path.join(__dirname, 'queue-fixture'),
 code: 'confirmation_required',
 reason: '测试审批',
 allowRun: true,
 runScope: 'file-write',
 allowSession: true,
 ...overrides
 }, { runId, agentId, taskId: runId });
 return promise.then(value => ({ value }), error => ({ error }));
}

function ids(service) {
 return service.pendingSnapshot().requests.map(request => request.id);
}

function assertRejected(outcome, code) {
 assert.ok(outcome.error instanceof PermissionError);
 assert.equal(outcome.error.code, code);
}

test('Approval queue: three concurrent experts remain FIFO without overwriting each other', async t => {
 const service = setup(t);
 const snapshots = [];
 const legacy = [];
 service.on('pending-changed', snapshot => snapshots.push(snapshot));
 service.on('request', request => legacy.push(request.id));
 const a = enqueue(service, 'team-1', 'A');
 const b = enqueue(service, 'team-1', 'B');
 const c = enqueue(service, 'team-1', 'C');
 const initial = service.pendingSnapshot();
 assert.equal(initial.revision,3);
 assert.deepEqual(initial.requests.map(r => r.context.agentId), ['A', 'B', 'C']);
 const [first, second, third] = ids(service);
 assert.equal(new Set([first, second, third]).size,3);
 assert.deepEqual(legacy, [first, second, third]);
 assert.equal(service.resolveHead(second, { approved: true }).ok, false);
 assert.deepEqual(ids(service), [first, second, third]);
 assert.equal(service.pendingSnapshot().revision,3);
 assert.equal(service.resolveHead(first, { approved: true }).ok, true);
 assert.equal((await a).value.allowed, true);
 assert.deepEqual(ids(service), [second, third]);
 assert.equal(service.resolveHead(second, { approved: false }).ok, true);
 assertRejected(await b, 'user_denied');
 assert.deepEqual(ids(service), [third]);
 assert.equal(service.resolveHead(third, { approved: true }).ok, true);
 assert.equal((await c).value.allowed, true);
 assert.deepEqual(ids(service), []);
 assert.deepEqual(snapshots.map(s => s.revision), [1,2,3,4,5,6]);
 assert.deepEqual(snapshots.map(s => s.requests.length), [1,2,3,2,1,0]);
});

test('Approval queue: a duplicate or stale decision cannot approve the next request', async t => {
 const service = setup(t);
 const a = enqueue(service, 'run-a', 'A');
 const b = enqueue(service, 'run-b', 'B');
 const [first, second] = ids(service);
 assert.equal(service.resolveHead(first, { approved: false }).ok, true);
 assertRejected(await a, 'user_denied');
 const revision = service.pendingSnapshot().revision;
 assert.equal(service.resolveHead(first, { approved: true, remember: 'run' }).ok, false);
 assert.equal(service.resolveHead(undefined, { approved: true }).ok, false);
 assert.equal(service.pendingSnapshot().revision, revision);
 assert.deepEqual(ids(service), [second]);
 assert.equal(service.runGrants.size,0);
 service.resolveHead(second, { approved: false });
 assertRejected(await b, 'user_denied');
});

test('Approval queue: renderer reload can recover a serializable, detached snapshot', async t => {
 const service = setup(t);
 const pending = enqueue(service, 'run-1', 'A');
 const snapshot = service.pendingSnapshot();
 const request = snapshot.requests[0];
 assert.ok(Number.isFinite(Date.parse(request.expiresAt)));
 assert.ok(Date.parse(request.expiresAt) > Date.parse(request.createdAt));
 assert.equal(Object.hasOwn(request, 'resolve'), false);
 assert.equal(Object.hasOwn(request, 'reject'), false);
 assert.equal(Object.hasOwn(request, 'timer'), false);
 assert.doesNotThrow(() => structuredClone(snapshot));
 request.context.runId = 'changed-by-consumer';
 request.targetPath = 'changed-by-consumer';
 snapshot.requests.length =0;
 const reloaded = service.pendingSnapshot();
 assert.equal(reloaded.requests.length,1);
 assert.equal(reloaded.requests[0].context.runId, 'run-1');
 assert.notEqual(reloaded.requests[0].targetPath, 'changed-by-consumer');
 service.resolveHead(reloaded.requests[0].id, { approved: true });
 assert.equal((await pending).value.allowed, true);
});

test('Approval queue: stopping one team removes only its requests and run grants', async t => {
 const service = setup(t);
 service.rememberRunGrant({ runId: 'team-1', scope: 'file-write' });
 service.rememberRunGrant({ runId: 'team-10', scope: 'file-write' });
 const a = enqueue(service, 'team-1', 'A');
 const b = enqueue(service, 'team-10', 'B');
 const c = enqueue(service, 'team-1', 'C');
 const [first, second, third] = ids(service);
 const changes = [];
 service.on('pending-changed', snapshot => changes.push(snapshot));
 assert.equal(service.cancelRun(''),0);
 assert.equal(service.cancelRun('team-1'),2);
 assert.equal(service.cancelRun('team-1'),0);
 assert.equal(changes.length,1);
 assertRejected(await a, 'canceled');
 assertRejected(await c, 'canceled');
 assert.deepEqual(ids(service), [second]);
 assert.equal(service.resolveHead(first, { approved: true }).ok, false);
 assert.equal(service.resolveHead(third, { approved: true }).ok, false);
 assert.equal(service.hasRunGrant({ runId: 'team-1' }, 'file-write'), null);
 assert.ok(service.hasRunGrant({ runId: 'team-10' }, 'file-write'));
 service.resolveHead(second, { approved: true });
 assert.equal((await b).value.allowed, true);
});

test('Approval queue: expiry removes the request and a late click cannot grant access', async t => {
 const service = setup(t,25);
 const snapshots = [];
 service.on('pending-changed', snapshot => snapshots.push(snapshot));
 const pending = enqueue(service, 'run-timeout', 'A');
 const [id] = ids(service);
 assertRejected(await pending, 'confirmation_timeout');
 assert.deepEqual(ids(service), []);
 assert.deepEqual(snapshots.map(s => s.requests.length), [1,0]);
 assert.equal(service.resolveHead(id, { approved: true, remember: 'run' }).ok, false);
 assert.equal(service.runGrants.size,0);
});

test('Approval queue: expiration is checked even before the delayed timer runs', async t => {
 const service = setup(t);
 const pending = enqueue(service, 'run-expired', 'A');
 const [id] = ids(service);
 service.pendingRequests.get(id).request.expiresAt = new Date(0).toISOString();
 assert.equal(service.resolveHead(id, { approved: true, remember: 'session' }).ok, false);
 assertRejected(await pending, 'confirmation_timeout');
 assert.deepEqual(ids(service), []);
 assert.equal(service.sessionGrants.size,0);
});

test('Approval queue: shutdown rejects all pending requests and clears transient run grants', async t => {
 const service = setup(t);
 const a = enqueue(service, 'project-1', 'A');
 const b = enqueue(service, 'team-2', 'B');
 service.rememberRunGrant({ runId: 'project-1', scope: 'file-read' });
 const before = service.pendingSnapshot().revision;
 assert.equal(service.cancelAll('应用退出'),2);
 assert.equal(service.cancelAll('重复退出'),0);
 assert.equal(service.pendingSnapshot().revision, before +1);
 assertRejected(await a, 'canceled');
 assertRejected(await b, 'canceled');
 assert.equal(service.pendingRequests.size,0);
 assert.equal(service.runGrants.size,0);
});

test('Approval queue: malformed approval payloads are not treated as consent', async t => {
 const service = setup(t);
 for (const approved of ['true',1, undefined, null, {}]) {
 const pending = enqueue(service, 'run-1', 'A');
 const [id] = ids(service);
 const result = service.resolveHead(id, { approved, remember: 'run' });
 assert.equal(result.approved, false);
 assertRejected(await pending, 'user_denied');
 }
 assert.equal(service.runGrants.size,0);
});

test('Approval queue: destructive MCP requests always require individual decisions', async t => {
 const service = setup(t);
 const context = { runId: 'run-mcp', agentId: 'mcp-agent' };
 const input = { context, serverId: 'stub', toolName: 'fixture', destructive: true };
 for (const remember of ['run', 'session']) {
 const pending = service.authorizeMcpTool(input);
 const [request] = service.pendingSnapshot().requests;
 assert.equal(request.allowRun, false);
 assert.equal(request.allowSession, false);
 assert.equal(request.mcp.destructive, true);
 service.resolveHead(request.id, { approved: true, remember });
 assert.equal((await pending).code, 'user_confirmed');
 }
 assert.equal(service.runGrants.size,0);
 assert.equal(service.customSessionGrants.size,0);
});

test('Approval queue: sensitive read decisions cannot create session grants', async t => {
 const service = setup(t);
 const pending = enqueue(service, 'run-sensitive', 'A', {
 operation: 'read', requiredAccess: 'read', code: 'credential_read_confirmation',
 allowRun: false, runScope: null, allowSession: true
 });
 const [request] = service.pendingSnapshot().requests;
 assert.equal(request.allowSession, false);
 assert.equal(request.allowRun, false);
 service.resolveHead(request.id, { approved: true, remember: 'session' });
 assert.equal((await pending).value.code, 'user_confirmed');
 assert.equal(service.sessionGrants.size,0);
 assert.equal(service.runGrants.size,0);
});

test('Approval queue: valid run grants end with the project even when no dialog is open', async t => {
 const service = setup(t);
 const pending = enqueue(service, 'project-1', 'A');
 const [id] = ids(service);
 service.resolveHead(id, { approved: true, remember: 'run' });
 assert.equal((await pending).value.code, 'run_grant');
 assert.ok(service.hasRunGrant({ runId: 'project-1' }, 'file-write'));
 assert.equal(service.cancelRun('project-1', '项目任务已结束'),0);
 assert.equal(service.hasRunGrant({ runId: 'project-1' }, 'file-write'), null);
});
