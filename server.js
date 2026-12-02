'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');

const ROOT = __dirname;
const RESOURCE_URI = 'concord://work-state';
const REFRESH_MS = 5000;
const PORT = Number(process.env.PORT || 4177);
const APP_AGENT_ID = 'agenthandshake:local-dashboard';
const APP_AGENT_KIND = 'agenthandshake';
const MAX_REQUEST_BYTES = 20000;
const PUBLIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/script.js', ['script.js', 'text/javascript; charset=utf-8']],
]);

let client;
let transport;
let snapshot;
let fetchedAt;
let connectionStatus = 'connecting';
let refreshRunning = false;
let retryDelay = 1000;
let stopping = false;
const locallyCreatedTaskIds = new Set();

function resolveExecutable(command) {
  if (path.isAbsolute(command)) return fs.existsSync(command) ? fs.realpathSync(command) : null;
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch {}
  }
  return null;
}

function loadConcordConfig() {
  const configPath = path.join(ROOT, '.mcp.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const server = config?.mcpServers?.concord;
  if (!server || typeof server.command !== 'string' || server.command !== 'concord-mcp') {
    throw new Error('Concord server is not configured with the expected executable');
  }
  if (server.args !== undefined && (!Array.isArray(server.args) || !server.args.every(arg => typeof arg === 'string'))) {
    throw new Error('Invalid Concord server arguments');
  }
  if (server.env !== undefined && (!server.env || typeof server.env !== 'object' || Array.isArray(server.env))) {
    throw new Error('Invalid Concord server environment');
  }
  return server;
}

function createConcordClient() {
  const config = loadConcordConfig();
  const executable = resolveExecutable(config.command);
  if (!executable) throw new Error('Configured Concord executable is unavailable');

  // Reuse the SDK shipped with the already-installed Concord MCP executable.
  const packageRequire = createRequire(executable);
  const { Client } = packageRequire('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = packageRequire('@modelcontextprotocol/sdk/client/stdio.js');
  const nextTransport = new StdioClientTransport({
    command: executable,
    args: config.args || [],
    env: {
      ...process.env,
      ...(config.env || {}),
      // This is a server-owned operator identity, never accepted from the browser.
      // Concord registers it when its MCP server starts and uses it as the actor.
      CONCORD_AGENT_ID: APP_AGENT_ID,
      CONCORD_AGENT_KIND: APP_AGENT_KIND,
    },
    cwd: ROOT,
    stderr: 'inherit',
  });
  const nextClient = new Client({ name: 'agenthandshake-local-api', version: '0.1.0' }, { capabilities: {} });
  return { nextClient, nextTransport };
}

const PRIVATE_KEY = /(^|_)(repo_root|worktree|cwd|env|command|args|credential|token|secret|password|authorization|api_key|apikey)(_|$)/i;
function publicValue(value) {
  if (Array.isArray(value)) return value.map(publicValue);
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (PRIVATE_KEY.test(key)) continue;
    result[key] = publicValue(child);
  }
  return result;
}

function parseWorkspaceState(result) {
  const text = result?.contents?.find(item => item.uri === RESOURCE_URI && typeof item.text === 'string')?.text
    ?? result?.contents?.find(item => typeof item.text === 'string')?.text;
  if (typeof text !== 'string') throw new Error('Concord resource did not return text');
  const state = JSON.parse(text);
  if (!state || typeof state !== 'object' || typeof state.workspace_id !== 'string' ||
      !Array.isArray(state.presence) || !Array.isArray(state.active)) {
    throw new Error('Concord resource returned an unexpected workspace-state shape');
  }
  return publicValue(state);
}

async function refresh() {
  if (refreshRunning || stopping) return;
  refreshRunning = true;
  try {
    if (!client) {
      ({ nextClient: client, nextTransport: transport } = createConcordClient());
      client.onerror = () => { connectionStatus = 'disconnected'; };
      transport.onclose = () => { connectionStatus = 'disconnected'; };
      await client.connect(transport);
      const resources = await client.listResources();
      if (!resources.resources?.some(resource => resource.uri === RESOURCE_URI)) {
        throw new Error('Concord workspace resource is unavailable');
      }
    }
    const result = await client.readResource({ uri: RESOURCE_URI });
    snapshot = parseWorkspaceState(result);
    fetchedAt = new Date().toISOString();
    connectionStatus = 'connected';
    retryDelay = 1000;
  } catch {
    connectionStatus = 'disconnected';
    if (client) {
      try { await client.close(); } catch {}
    }
    client = undefined;
    transport = undefined;
  } finally {
    refreshRunning = false;
    if (!stopping) {
      const delay = connectionStatus === 'connected' ? REFRESH_MS : retryDelay;
      if (connectionStatus !== 'connected') retryDelay = Math.min(retryDelay * 2, 30000);
      setTimeout(refresh, delay).unref();
    }
  }
}

class ApiError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const TOOL_ALLOWLIST = new Set(['start_work', 'inspect_work', 'update_work', 'transfer_work', 'finish_work']);

function toolError(result, fallback = 'Concord could not complete the requested operation') {
  const structured = result?.structuredContent || {};
  const text = result?.content?.find(item => item.type === 'text')?.text || '';
  if (/version conflict/i.test(text)) {
    return new ApiError(409, 'stale_version', 'This task changed in Concord. Refresh its details and try again.');
  }
  const code = structured.error_code || 'concord_error';
  if (code === 'target_unreachable') {
    return new ApiError(502, code, 'Concord could not reach the selected agent. The message was not delivered.');
  }
  if (code === 'unauthorized') {
    return new ApiError(403, code, 'Concord did not authorize this collaboration action.');
  }
  return new ApiError(502, code, fallback);
}

async function callConcordTool(name, args, fallback) {
  if (!TOOL_ALLOWLIST.has(name)) throw new ApiError(400, 'unsupported_operation', 'That Concord operation is not available.');
  if (connectionStatus !== 'connected' || !client) {
    throw new ApiError(503, 'concord_unavailable', 'Concord is not connected. Try again when the connection returns.');
  }
  let result;
  try {
    result = await client.callTool({ name, arguments: args });
  } catch {
    connectionStatus = 'disconnected';
    throw new ApiError(503, 'concord_unavailable', 'Concord is not connected. Try again when the connection returns.');
  }
  if (result?.isError) throw toolError(result, fallback);
  if (!result?.structuredContent) throw new ApiError(502, 'invalid_concord_response', 'Concord returned an unexpected response.');
  return result.structuredContent;
}

function requireConnectedSnapshot() {
  if (connectionStatus !== 'connected' || !snapshot) {
    throw new ApiError(503, 'concord_unavailable', 'Concord workspace information is not available right now.');
  }
}

function registeredAgent(agentId) {
  const communications = Array.isArray(snapshot?.communications) ? snapshot.communications : [];
  const agent = communications.find(record => record?.agentId === agentId);
  if (!agent) throw new ApiError(400, 'unknown_agent', 'Choose an agent returned by the current Concord workspace snapshot.');
  return agent;
}

function makeIdempotencyKey(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(value)) {
    throw new ApiError(400, 'invalid_request', 'A valid request ID is required.');
  }
  return `agenthandshake-ui:${value}`;
}

async function ensureAppAgentRegistered() {
  const probe = await client.callTool({ name: 'inspect_work', arguments: { agent_id: APP_AGENT_ID } });
  if (probe?.isError || probe?.structuredContent?.scope !== 'agent' || probe?.structuredContent?.agentId !== APP_AGENT_ID) {
    throw toolError(probe, 'The AgentHandshake service identity is not registered with Concord.');
  }
}

function parseActionBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let tooLarge = false;
    request.on('data', chunk => {
      if (tooLarge) return;
      raw += chunk.toString('utf8');
      if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) {
        tooLarge = true;
        raw = '';
      }
    });
    request.on('end', () => {
      if (tooLarge) return reject(new ApiError(413, 'request_too_large', 'Request body is too large.'));
      try {
        const parsed = JSON.parse(raw || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        resolve(parsed);
      } catch {
        reject(new ApiError(400, 'invalid_json', 'Send a valid JSON object.'));
      }
    });
    request.on('error', () => reject(new ApiError(400, 'invalid_request', 'Request could not be read.')));
  });
}

function onlyKeys(body, allowed) {
  if (Object.keys(body).some(key => !allowed.has(key))) {
    throw new ApiError(400, 'invalid_request', 'Request contains unsupported fields.');
  }
}

function allowedHost(request) {
  try {
    const url = new URL(`http://${request.headers.host || ''}`);
    return ['127.0.0.1', 'localhost'].includes(url.hostname) && Number(url.port || 80) === PORT;
  } catch {
    return false;
  }
}

function isSameOriginRequest(request) {
  if (!allowedHost(request)) return false;
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin') return false;
  try {
    const origin = new URL(request.headers.origin || '');
    const host = new URL(`http://${request.headers.host}`);
    return origin.protocol === 'http:' && origin.origin === host.origin && ['localhost', '127.0.0.1'].includes(origin.hostname);
  } catch {
    return false;
  }
}

function validateJsonPost(request) {
  if (!isSameOriginRequest(request)) throw new ApiError(403, 'origin_rejected', 'This request must come from the local AgentHandshake page.');
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
    throw new ApiError(415, 'content_type_required', 'Use application/json for this request.');
  }
}

function compactMessage(message) {
  return {
    messageId: message.messageId,
    senderAgentId: message.senderAgentId,
    recipientAgentId: message.recipientAgentId,
    replyToMessageId: message.replyToMessageId,
    content: message.content,
    expectsReply: message.expectsReply,
    status: message.status,
    createdAt: message.createdAt,
    deliveredAt: message.deliveredAt,
    readAt: message.readAt,
    repliedAt: message.repliedAt,
    failedAt: message.failedAt,
    errorCode: message.errorCode,
    receipt: message.receipt,
  };
}

async function readDashboardMessages() {
  const result = await client.callTool({ name: 'inspect_work', arguments: { agent_id: APP_AGENT_ID } });
  if (result?.isError) {
    const errorText = result.content?.find(item => item.type === 'text')?.text || '';
    if (/not registered/i.test(errorText)) {
      return { available: false, reason: 'Send a message or create a task to register the local dashboard identity with Concord.' };
    }
    throw toolError(result, 'Could not read the dashboard message history.');
  }
  const communication = result.structuredContent;
  if (communication?.scope !== 'agent' || communication?.agentId !== APP_AGENT_ID) throw new ApiError(502, 'invalid_concord_response', 'Concord returned an unexpected message view.');
  return {
    available: true,
    agentId: APP_AGENT_ID,
    inbox: (communication.inbox || []).map(compactMessage),
    outbox: (communication.outbox || []).map(compactMessage),
  };
}

function knownTask(taskId) {
  const active = Array.isArray(snapshot?.active) ? snapshot.active : [];
  const reviews = Array.isArray(snapshot?.reviewReady) ? snapshot.reviewReady : [];
  return locallyCreatedTaskIds.has(taskId) || active.some(task => task.taskId === taskId) || reviews.some(task => task.taskId === taskId);
}

function compactTaskContext(context) {
  const task = context.task || {};
  const pick = (source, keys) => Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, publicValue(source[key])]));
  return {
    task: pick(task, ['taskId', 'title', 'status', 'version', 'agentId', 'assignedAgentId', 'createdAt', 'updatedAt', 'summary', 'notes']),
    ownerLiveness: context.owner_liveness ?? null,
    updates: (context.updates || []).map(update => pick(update, ['id', 'kind', 'content', 'agent', 'createdAt'])),
    ownershipHistory: (context.ownership_history || []).map(event => pick(event, ['id', 'transition', 'actorAgentId', 'fromAgentId', 'toAgentId', 'fromStatus', 'toStatus', 'fromVersion', 'toVersion', 'reason', 'createdAt'])),
    latestHandoff: context.latest_handoff ? publicValue(context.latest_handoff) : null,
    pendingHandoff: context.pending_handoff ? publicValue(context.pending_handoff) : null,
    latestReview: context.latest_review ? publicValue(context.latest_review) : null,
    messages: (context.messages || []).map(compactMessage),
  };
}

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

async function apiRoute(request, response) {
  if (!allowedHost(request)) return sendJson(response, 403, { error: 'Loopback host required.' });
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
  if (request.method === 'GET') {
    if (pathname === '/api/health') {
      const connected = connectionStatus === 'connected';
      return sendJson(response, connected ? 200 : 503, {
        ok: connected,
        concord: { status: connectionStatus, lastSuccessAt: fetchedAt || null },
      });
    }
    if (pathname === '/api/concord/state') {
      if (snapshot) return sendJson(response, 200, {
        status: connectionStatus === 'connected' ? 'connected' : 'stale',
        fetchedAt,
        state: snapshot,
      });
      return sendJson(response, 503, {
        status: 'unavailable',
        error: 'Concord workspace state is currently unavailable',
      });
    }
    if (pathname === '/api/concord/messages') {
      if (connectionStatus !== 'connected' || !client) {
        return sendJson(response, 503, { available: false, error: 'Concord message history is unavailable while disconnected.' });
      }
      const messages = await readDashboardMessages();
      return sendJson(response, 200, messages);
    }
    const taskMatch = pathname.match(/^\/api\/concord\/tasks\/([^/]+)$/);
    if (taskMatch) {
      requireConnectedSnapshot();
      let taskId;
      try { taskId = decodeURIComponent(taskMatch[1]); } catch {
        throw new ApiError(400, 'invalid_task_id', 'Task ID is not valid.');
      }
      if (!knownTask(taskId)) throw new ApiError(404, 'task_not_found', 'This task is not in the current Concord workspace view.');
      const context = await callConcordTool('inspect_work', { task_id: taskId, agent_id: APP_AGENT_ID }, 'Concord could not load this task history.');
      if (context.scope !== 'task') throw new ApiError(502, 'invalid_concord_response', 'Concord returned an unexpected task view.');
      return sendJson(response, 200, { available: true, history: compactTaskContext(context) });
    }
    const file = PUBLIC_FILES.get(pathname);
    if (!file) return sendJson(response, 404, { error: 'Not found' });
    try {
      const body = fs.readFileSync(path.join(ROOT, file[0]));
      response.writeHead(200, {
        'content-type': file[1],
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      });
      response.end(body);
    } catch {
      sendJson(response, 404, { error: 'Not found' });
    }
    return;
  }

  if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
  validateJsonPost(request);
  const body = await parseActionBody(request);
  requireConnectedSnapshot();

  if (pathname === '/api/concord/messages') {
    onlyKeys(body, new Set(['to_agent_id', 'content', 'request_id', 'reply_to_message_id']));
    if (typeof body.content !== 'string' || !body.content.trim() || body.content.trim().length > 12000) {
      throw new ApiError(400, 'invalid_content', 'Enter a message between 1 and 12,000 characters.');
    }
    const idempotencyKey = makeIdempotencyKey(body.request_id);
    await ensureAppAgentRegistered();
    let recipient;
    let taskId;
    let operation = 'prompt';
    if (body.reply_to_message_id !== undefined) {
      if (typeof body.reply_to_message_id !== 'string' || body.reply_to_message_id.length > 80) {
        throw new ApiError(400, 'invalid_message_id', 'Message ID is not valid.');
      }
      const current = await readDashboardMessages();
      const parent = (current.inbox || []).find(message => message.messageId === body.reply_to_message_id);
      if (!parent || parent.status === 'failed' || parent.status === 'replied') {
        throw new ApiError(409, 'message_not_replyable', 'That message is unavailable or has already been answered.');
      }
      recipient = parent.senderAgentId;
      taskId = parent.taskId || undefined;
      operation = 'reply';
    } else {
      const target = registeredAgent(body.to_agent_id);
      if (target.agentId === APP_AGENT_ID) throw new ApiError(400, 'invalid_recipient', 'Choose a different registered agent.');
      recipient = target.agentId;
    }

    const result = await callConcordTool('update_work', {
      operation,
      agent_id: APP_AGENT_ID,
      to_agent_id: operation === 'prompt' ? recipient : undefined,
      reply_to_message_id: operation === 'reply' ? body.reply_to_message_id : undefined,
      task_id: taskId,
      content: body.content.trim(),
      expects_reply: operation === 'prompt',
      idempotency_key: idempotencyKey,
      delivery_mode: 'steer',
    }, 'Concord could not send this message.');
    return sendJson(response, 201, {
      available: true,
      message: {
        messageId: result.message_id,
        senderAgentId: result.sender_agent_id,
        recipientAgentId: result.recipient_agent_id,
        replyToMessageId: result.reply_to_message_id,
        status: result.status,
        receipt: result.receipt,
        delivery: result.delivery,
        outlook: result.outlook,
        taskId: result.task_id,
      },
    });
  }

  if (pathname === '/api/concord/tasks') {
    onlyKeys(body, new Set(['title', 'description', 'to_agent_id', 'request_id']));
    if (typeof body.title !== 'string' || body.title.trim().length < 3 || body.title.trim().length > 160) {
      throw new ApiError(400, 'invalid_title', 'Task title must be between 3 and 160 characters.');
    }
    if (typeof body.description !== 'string' || !body.description.trim() || body.description.trim().length > 12000) {
      throw new ApiError(400, 'invalid_description', 'Task description must be between 1 and 12,000 characters.');
    }
    const requestId = makeIdempotencyKey(body.request_id);
    const target = registeredAgent(body.to_agent_id);
    if (target.agentId === APP_AGENT_ID) throw new ApiError(400, 'invalid_recipient', 'Choose a different registered agent.');
    await ensureAppAgentRegistered();
    const taskId = `agenthandshake-${requestId.slice('agenthandshake-ui:'.length)}`;
    const existing = await client.callTool({ name: 'inspect_work', arguments: { task_id: taskId, agent_id: APP_AGENT_ID } });
    if (!existing.isError && existing.structuredContent?.task?.taskId === taskId) {
      throw new ApiError(409, 'duplicate_request', 'A task already exists for this request ID. Refresh the workspace before continuing.');
    }
    const created = await callConcordTool('start_work', {
      task_id: taskId,
      title: body.title.trim(),
      kind: APP_AGENT_KIND,
      agent_id: APP_AGENT_ID,
      summary: body.description.trim(),
      notes: body.description.trim(),
      modules: ['dashboard-created-collaboration'],
      domains: ['agenthandshake-collaboration'],
    }, 'Concord could not create this collaboration task.');
    locallyCreatedTaskIds.add(taskId);

    let assignment;
    try {
      assignment = await callConcordTool('transfer_work', {
        task_id: taskId,
        action: 'assign',
        agent_id: APP_AGENT_ID,
        expected_version: created.version,
        to_agent_id: target.agentId,
        reason: 'Assigned from the AgentHandshake dashboard collaboration request.',
      }, 'Concord created the task but could not assign it to the selected agent.');
    } catch (error) {
      void refresh();
      const failure = error instanceof ApiError ? error : new ApiError(502, 'concord_error', 'Concord could not assign the created task.');
      return sendJson(response, 201, {
        task: {
          taskId,
          status: created.status,
          version: created.version,
          ownerAgentId: created.agent_id,
          assignedAgentId: created.assigned_agent_id,
          title: body.title.trim(),
          summary: body.description.trim(),
        },
        assignment: { status: 'failed', version: created.version, error: failure.message },
        notification: { status: 'not_attempted', error: 'No agent prompt was sent because assignment did not succeed.' },
      });
    }

    let notification;
    try {
      notification = await callConcordTool('update_work', {
        operation: 'prompt',
        agent_id: APP_AGENT_ID,
        to_agent_id: target.agentId,
        task_id: taskId,
        content: `New collaboration request: ${body.title.trim()}\n\n${body.description.trim()}\n\nPlease review the task in Concord and accept or decline it through your Concord workflow.`,
        expects_reply: true,
        idempotency_key: requestId,
        delivery_mode: 'steer',
      }, 'Concord created and assigned the task, but could not notify the selected agent.');
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      notification = { status: 'failed', error: error.message, errorCode: error.code, message_id: error.details?.message_id || null };
    }
    void refresh();
    return sendJson(response, 201, {
      task: {
        taskId: assignment.task_id,
        status: assignment.status,
        version: assignment.version,
        ownerAgentId: assignment.agent_id,
        assignedAgentId: assignment.assigned_agent_id,
        title: body.title.trim(),
        summary: body.description.trim(),
      },
      assignment: { status: assignment.status, version: assignment.version },
      notification: {
        status: notification.status,
        messageId: notification.message_id || null,
        recipientAgentId: notification.recipient_agent_id || target.agentId,
        delivery: notification.delivery || null,
        receipt: notification.receipt || null,
        outlook: notification.outlook || null,
        error: notification.error || null,
      },
    });
  }

  return sendJson(response, 404, { error: 'Not found' });
}

const server = http.createServer((request, response) => {
  void apiRoute(request, response).catch(error => {
    if (response.headersSent) return response.destroy();
    const apiError = error instanceof ApiError ? error : new ApiError(502, 'internal_error', 'AgentHandshake could not complete that request.');
    sendJson(response, apiError.statusCode, {
      error: apiError.message,
      code: apiError.code,
      ...(apiError.details?.message_id ? { messageId: apiError.details.message_id } : {}),
    });
  });
});

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('PORT must be a valid TCP port');
server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`AgentHandshake local server listening on http://127.0.0.1:${PORT}\n`);
  refresh();
});

async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  if (client) {
    try { await client.close(); } catch {}
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
