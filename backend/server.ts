
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Bootstrap, ErrorResponse, Layout, WorkflowRevision } from '../contracts/model.ts';
import { terminalRun } from '../contracts/model.ts';
import { validators } from '../contracts/schemas.ts';
import { starter, starterLayout } from '../node_templates/starter.ts';
import { Engine } from './engine/engine.ts';
import { ensure, fail, WorkbenchError } from './errors.ts';
import { builtinProvider, builtinSpecs } from './executors/builtins.ts';
import type { ExecutionProvider } from './executors/protocol.ts';
import { buildPlan, sliceWorkflow } from './graph/plan.ts';
import { interchangeable } from './graph/components.ts';
import { createRegistry } from './graph/registry.ts';
import { Ledger } from './ledger/ledger.ts';
import { LibraryStore } from './ledger/library.ts';
import { frontend } from './settings.ts';

function limitDocument(body: unknown) {
  const queue: Array<{ value: unknown; depth: number }> = [{ value: body, depth: 0 }];
  for (const { value, depth } of queue) {
    if (depth > 40 || queue.length > 20_000) fail('DOCUMENT_LIMIT', '', 'JSON 层数或元素数量超过本阶段限制');
    if (typeof value === 'number' && !Number.isFinite(value)) fail('JSON_NUMBER', '', 'JSON 数字必须有限');
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) queue.push({ value: child, depth: depth + 1 });
    }
  }
}

export async function createApp(options: { database: string; quiet?: boolean; provider?: ExecutionProvider }) {
  const host = '127.0.0.1';
  const app = Fastify({ logger: !options.quiet, bodyLimit: 65_536 });
  const ledger = new Ledger(options.database);
  const provider = options.provider ?? builtinProvider;
  const engine = new Engine(ledger, provider);
  const library = new LibraryStore(ledger);
  const registry = createRegistry(undefined, library);
  const token = randomBytes(24).toString('base64url');
  const sessionFor = (authority: string) => 'workbench_session_' + (authority.split(':')[1] ?? '80') + '=' + token;
  const streams = new Set<PassThrough>();

  app.addHook('onRequest', async (req, reply) => {
    if (!/^127\.0\.0\.1(?::[0-9]+)?$/.test(req.host) ||
        (req.headers.origin !== undefined && req.headers.origin !== 'http://' + req.host) ||
        ['cross-site', 'same-site'].includes(String(req.headers['sec-fetch-site']))) {
      throw new WorkbenchError('LOCAL_ORIGIN_REQUIRED', '', '仅允许同源本地访问', 403);
    }
    reply.headers({
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    if (req.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
      if (!req.headers.cookie?.split(/;\s*/).includes(sessionFor(req.host))) {
        throw new WorkbenchError('SESSION_REQUIRED', '', '请先打开工作台页面建立本地会话', 401);
      }
    }
  });

  app.setErrorHandler((error, req, reply) => {
    const statusCode = (error as { statusCode?: number }).statusCode;
    const known = error instanceof WorkbenchError;
    const status = known ? error.status : statusCode && statusCode < 500 ? statusCode : 500;
    if (status === 500) req.log.error(error);
    const body: ErrorResponse = {
      schemaVersion: 1,
      error: known ? { ...error.issue, issues: error.issues } :
        { code: 'HTTP_' + status, path: '', message: status === 500 ? '本地服务错误' : '请求格式或大小无效' },
    };
    void reply.code(status).send(body);
  });
  app.setNotFoundHandler((_req, reply) => {
    const body: ErrorResponse = {
      schemaVersion: 1, error: { code: 'NOT_FOUND', message: '未找到接口或资源', path: '' },
    };
    return reply.code(404).send(body);
  });

  app.addHook('preClose', async () => {
    for (const stream of streams) stream.destroy();
  });
  app.addHook('onClose', async () => {
    await engine.idle();
    ledger.close();
  });

  try {
    for (const id of ledger.interrupted()) engine.recover(id);
    await app.register(fastifyStatic, { root: frontend, prefix: '/', serve: false, cacheControl: false });
    app.get('/', async (req, reply) => {
      reply.header('Set-Cookie', sessionFor(req.host) + '; Path=/; HttpOnly; SameSite=Strict');
      reply.header('Cache-Control', 'no-store');
      return reply.sendFile('index.html');
    });
    app.get<{ Params: { name: string } }>('/assets/:name', async (req, reply) => {
      if (!/^[a-zA-Z0-9_.-]+\.(?:js|css)$/.test(req.params.name)) return reply.code(404).send();
      return reply.sendFile('assets/' + req.params.name);
    });
    app.get('/api/bootstrap', (): Bootstrap => ({
      schemaVersion: 1, template: starter, layout: starterLayout, nodes: builtinSpecs, capabilities: provider.capabilities,
      library: library.list(),
    }));
    app.get('/api/health', () => ({ status: 'ok', sqlite: ledger.diagnostics, node: process.version }));
    app.get('/api/runs', () => ledger.list());
    app.get<{ Params: { id: string } }>('/api/runs/:id', (req) => ledger.get(req.params.id));
    app.get('/api/library', () => library.list());
    app.post('/api/compatibility', (req) => {
      limitDocument(req.body);
      const { from, to } = (req.body ?? {}) as { from?: unknown; to?: unknown };
      ensure(validators.nodeInstance, from, '/from');
      ensure(validators.nodeInstance, to, '/to');
      return { compatible: from.kind === to.kind && interchangeable(registry.resolve(from, '/from'), registry.resolve(to, '/to')) };
    });
    app.post('/api/components', (req, reply) => {
      limitDocument(req.body);
      return reply.code(201).send(library.publish(req.body));
    });
    app.post('/api/identities', (req, reply) => {
      limitDocument(req.body);
      return reply.code(201).send(library.saveIdentity(req.body));
    });

    function compilePayload(body: unknown) {
      limitDocument(body);
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some((key) => !['workflow', 'layout', 'targets'].includes(key))) {
        fail('BODY_INVALID', '', '请求需要 workflow 和可选 layout、targets');
      }
      const { workflow, layout = { positions: {} }, targets = [] } = body as { workflow: WorkflowRevision; layout?: Layout; targets?: string[] };
      ensure(validators.workflow, workflow, '/workflow');
      ensure(validators.layout, layout, '/layout');
      if (!Array.isArray(targets) || targets.length > 80 || targets.some((target) => typeof target !== 'string')) {
        fail('RUN_TARGET', '/targets', '局部运行目标必须是节点 ID 列表');
      }
      const selected = sliceWorkflow(workflow, targets);
      const graph = buildPlan(selected, registry, library);
      return { workflow: selected, layout, graph };
    }

    app.post('/api/compile', (req) => {
      const { graph } = compilePayload(req.body);
      return { valid: true, order: graph.order };
    });
    app.post('/api/runs', (req, reply) => {
      const { workflow, layout, graph } = compilePayload(req.body);
      const run = ledger.create(workflow, layout);
      engine.enqueue(run, graph);
      return reply.code(202).send(run);
    });

    app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/runs/:id/events', (req, reply) => {
      const { id } = req.params;
      ledger.state(id);
      const value = String(req.headers['last-event-id'] ?? req.query.after ?? '0');
      if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new WorkbenchError('CURSOR_INVALID', '/after', 'SSE 游标无效', 400);
      }
      let cursor = Number(value);
      let lastWrite = Date.now();
      const stream = new PassThrough();
      let timer: NodeJS.Timeout | undefined;
      const stop = () => {
        clearTimeout(timer);
        streams.delete(stream);
        stream.destroy();
      };
      streams.add(stream);
      reply.raw.once('close', stop);
      stream.once('close', stop);
      stream.write('retry: 500\n: connected\n\n');
      const pump = () => {
        if (stream.destroyed) return;
        try {
          const events = ledger.events(id, cursor);
          for (const event of events) {
            cursor = event.seq;
            const writable = stream.write('id: ' + cursor + '\ndata: ' + JSON.stringify(event) + '\n\n');
            lastWrite = Date.now();
            if (!writable) {
              stream.once('drain', pump);
              return;
            }
          }
          if (events.length < 100 && terminalRun(ledger.state(id))) {
            // The terminal event could have committed since the page was read.
            if (!ledger.events(id, cursor).length) { stream.end(); return; }
          }
          if (Date.now() - lastWrite > 10_000) {
            stream.write(': heartbeat\n\n');
            lastWrite = Date.now();
          }
          timer = setTimeout(pump, events.length === 100 ? 0 : 100);
        } catch (error) {
          req.log.error(error);
          stop();
        }
      };
      timer = setTimeout(pump, 0);
      return reply.type('text/event-stream; charset=utf-8')
        .header('Cache-Control', 'no-cache, no-store').header('X-Accel-Buffering', 'no')
        .send(stream);
    });
    return { app, host, diagnostics: ledger.diagnostics };
  } catch (error) {
    await app.close();
    throw error;
  }
}
