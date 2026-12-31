
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Bootstrap, ErrorResponse, Layout, Values, WorkflowRevision } from '../contracts/model.ts';
import { terminalRun } from '../contracts/model.ts';
import { defaultSchedule, quotaReady } from '../contracts/schedule.ts';
import { validators } from '../contracts/schemas.ts';
import { starter, starterLayout } from '../node_templates/starter.ts';
import { Engine } from './engine/engine.ts';
import { parseSchedule, paths, quotaReading } from './engine/settings.ts';
import { ensure, fail, WorkbenchError } from './errors.ts';
import { builtinProvider, builtinSpecs } from './executors/builtins.ts';
import type { ExecutionProvider } from './executors/protocol.ts';
import { buildPlan, sliceWorkflow } from './graph/plan.ts';
import { interchangeable } from './graph/components.ts';
import { createRegistry } from './graph/registry.ts';
import { Ledger } from './ledger/ledger.ts';
import { LibraryStore } from './ledger/library.ts';
import { DataStore } from './local/data.ts';
import { Programs } from './local/programs.ts';
import { csvToolId, sampleTool, ToolStore, toolSpec } from './local/tools.ts';
import type { TrustedTool } from './local/tools.ts';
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

export async function createApp(options: {
  database: string; quiet?: boolean; provider?: ExecutionProvider; dataRoots?: Record<string, string>; python?: string;
  localTools?: readonly TrustedTool[];
}) {
  const host = '127.0.0.1';
  const app = Fastify({ logger: !options.quiet, bodyLimit: 65_536 });
  const ledger = new Ledger(options.database);
  let data: DataStore;
  try {
    data = new DataStore(ledger.db, options.database, options.dataRoots ??
      (process.env.WORKBENCH_DATA_ROOTS ? JSON.parse(process.env.WORKBENCH_DATA_ROOTS) as Record<string, string> : undefined));
  } catch (error) {
    ledger.close();
    throw error;
  }
  const tools = new ToolStore(ledger.db, options.python, options.localTools);
  const programs = new Programs(data, tools);
  const baseProvider = options.provider ?? builtinProvider;
  const provider: ExecutionProvider = {
    capabilities: [...baseProvider.capabilities, { id: 'local-data', availability: 'available', detail: '本地数据目录、固定程序与确定性缓存' },
      { id: 'durable-schedule', availability: 'available', detail: '持久运行、人工审批、安全暂停、最多四个并行活动' },
      { id: 'mock-quota', availability: 'simulated', detail: '额度模拟 · 手动复查模拟读数' },
      { id: 'scheduled-trigger', availability: 'unavailable', detail: '自动和定时触发未启用' }],
    resolve: (operation, revision) => programs.resolve(operation, revision) ?? baseProvider.resolve(operation, revision),
    scheduling(operation, revision) {
      if (operation.startsWith('tool.')) return { resources: ['local-program'],
        idempotent: !!tools.get(operation.slice(5), revision)?.manifest.runtime.idempotent };
      return baseProvider.scheduling?.(operation, revision) ??
        { resources: [], idempotent: builtinSpecs.some(({ implementation }) => implementation.operation === operation) };
    },
  };
  const engine = new Engine(ledger, provider, (baseline, value) => data.delta(baseline, value));
  const registered = (operation: string, revisionId: string) => {
    if (!operation.startsWith('tool.')) return;
    const entry = tools.get(operation.slice(5), revisionId);
    return entry && toolSpec(entry);
  };
  const library = new LibraryStore(ledger, registered);
  const registry = createRegistry(undefined, library, registered);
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
    engine.stopAdmission();
    for (const stream of streams) stream.destroy();
  });
  app.addHook('onClose', async () => {
    await engine.idle();
    ledger.close();
  });

  try {
    for (const id of ledger.interrupted()) {
      try { await engine.recover(id, buildPlan(ledger.get(id).workflow, registry, library)); }
      catch (error) {
        app.log.error(error);
        ledger.atomic(() => {
          ledger.setState(id, 'NEEDS_RECONCILIATION');
          ledger.event({ runId: id, type: 'run.state', source: 'system', at: new Date().toISOString(),
            payload: { state: 'NEEDS_RECONCILIATION', error: { code: 'RECOVERY_PLAN', path: '', message: '固定运行计划无法恢复，请核对依赖修订。' } } });
        });
      }
    }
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
      schemaVersion: 1, template: starter, layout: starterLayout, nodes: [...builtinSpecs, ...tools.specs()], capabilities: provider.capabilities,
      library: library.list(),
    }));
    app.get('/api/health', () => ({ status: 'ok', sqlite: ledger.diagnostics, node: process.version }));
    app.get('/api/runs', () => ledger.list());
    app.get<{ Params: { id: string } }>('/api/runs/:id', (req) => ledger.get(req.params.id));
    app.get('/api/library', () => library.list());
    app.get('/api/local', () => ({ roots: data.listRoots(), sampleTool }));
    app.get<{ Querystring: { q?: string } }>('/api/data', (req) => data.list(req.query.q));
    app.post('/api/data', async (req, reply) => {
      limitDocument(req.body);
      return reply.code(201).send(await data.register(req.body));
    });
    app.get<{ Params: { id: string } }>('/api/data/:id', (req) => data.detail(req.params.id));
    app.post<{ Params: { id: string } }>('/api/data/:id/verify', (req) => data.detail(req.params.id, true));
    app.get<{ Params: { id: string } }>('/api/data/:id/impact', (req) => data.impact(req.params.id));
    app.post<{ Params: { id: string }; Body: { pinned?: boolean } }>('/api/data/:id/pin', (req) => {
      if (typeof req.body?.pinned !== 'boolean') fail('PIN_INVALID', '/pinned', '需要明确的固定状态');
      return data.setPin(req.params.id, req.body.pinned);
    });
    app.get<{ Querystring: { q?: string; type?: string; tag?: string } }>('/api/tools', (req) =>
      tools.search(req.query.q, req.query.type, req.query.tag));
    app.post<{ Body: { toolId?: string; release?: string } }>('/api/tools', async (req, reply) => {
      if (typeof req.body?.toolId !== 'string' || typeof req.body?.release !== 'string') fail('TOOL_UNAVAILABLE', '/tool', '只能发布本机已登记的受审查入口');
      return reply.code(201).send(await tools.publish(req.body.toolId, req.body.release));
    });
    app.get<{ Params: { id: string; revision: string } }>('/api/tools/:id/:revision', (req) =>
      tools.get(req.params.id, req.params.revision) ?? fail('TOOL_UNAVAILABLE', '/tool', '找不到固定工具修订'));
    app.post<{ Params: { id: string; revision: string }; Body: { enabled?: boolean } }>('/api/tools/:id/:revision/status', (req) => {
      if (typeof req.body?.enabled !== 'boolean') fail('TOOL_STATUS', '/enabled', '需要明确的启停状态');
      return tools.setEnabled(req.params.id, req.params.revision, req.body.enabled);
    });
    app.get('/api/cache/preview', () => programs.gcPreview());
    app.get<{ Params: { id: string } }>('/api/programs/:id', (req) =>
      programs.record(req.params.id) ?? fail('PROGRAM_UNAVAILABLE', '/attemptId', '尚无本地程序尝试'));
    app.get<{ Params: { id: string } }>('/api/programs/:id/log', async (req) => ({ text: await programs.log(req.params.id) }));
    app.post<{ Params: { id: string } }>('/api/programs/:id/cancel', (req) =>
      ({ requested: programs.cancel(req.params.id) }));
    app.post('/api/local/example', async () => {
      const found = data.list('numbers.csv').find((item) => item.ref.locator.rootId === 'examples' &&
        item.ref.locator.relativePath === 'numbers.csv' && item.asset.role === 'source' && item.asset.shape === 'file');
      const tool = await tools.publish(csvToolId, 'strict');
      const input = await data.register({ rootId: 'examples', path: 'numbers.csv', name: '示例整数 CSV', objectId: found?.asset.id });
      return { tool, input };
    });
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
        || Object.keys(body).some((key) => !['workflow', 'layout', 'targets', 'schedule'].includes(key))) {
        fail('BODY_INVALID', '', '请求需要 workflow 和可选 layout、targets');
      }
      const { workflow, layout = { positions: {} }, targets = [], schedule } = body as
        { workflow: WorkflowRevision; layout?: Layout; targets?: string[]; schedule?: unknown };
      ensure(validators.workflow, workflow, '/workflow');
      ensure(validators.layout, layout, '/layout');
      if (!Array.isArray(targets) || targets.length > 80 || targets.some((target) => typeof target !== 'string')) {
        fail('RUN_TARGET', '/targets', '局部运行目标必须是节点 ID 列表');
      }
      const selected = sliceWorkflow(workflow, targets);
      const graph = buildPlan(selected, registry, library);
      return { workflow: selected, layout, graph, schedule: parseSchedule(schedule) };
    }

    app.post('/api/compile', (req) => {
      const { graph } = compilePayload(req.body);
      return { valid: true, order: graph.order };
    });
    app.post('/api/runs', (req, reply) => {
      const { workflow, layout, graph, schedule } = compilePayload(req.body);
      const run = ledger.create(workflow, layout, schedule);
      engine.enqueue(run, graph);
      return reply.code(202).send(run);
    });
    app.post<{ Params: { id: string } }>('/api/runs/:id/control', async (req) => {
      limitDocument(req.body);
      const { id } = req.params;
      const { action, activationId, decision, response, confirmed, quota, breakpoints } = (req.body ?? {}) as {
        action?: string; activationId?: string; decision?: 'approve' | 'reject'; response?: Values;
        confirmed?: boolean; quota?: unknown; breakpoints?: unknown;
      };
      let schedule = false;
      if (action === 'pause') engine.pause(id);
      else if (action === 'resume') schedule = engine.resume(id);
      else if (action === 'quota') {
        const reading = quotaReading(quota);
        engine.quota(id, reading);
        schedule = quotaReady(reading) && ledger.state(id) === 'RUNNING';
      }
      else if (action === 'breakpoints') engine.breakpoints(id, paths(breakpoints));
      else if (action === 'cancel' && typeof activationId === 'string') await engine.cancel(id, activationId);
      else if (action === 'recheck' && ledger.state(id) === 'NEEDS_RECONCILIATION') {
        await engine.recover(id, buildPlan(ledger.get(id).workflow, registry, library));
      }
      else if (action === 'approval' && typeof activationId === 'string' && ['approve', 'reject'].includes(decision ?? '') &&
        (response === undefined || (response && typeof response === 'object' && !Array.isArray(response)))) {
        schedule = engine.approve(id, activationId, decision!, response);
      } else if ((action === 'retry' || action === 'skip') && typeof activationId === 'string') {
        schedule = engine.resolveFailure(id, activationId, action, confirmed === true);
      } else fail('RUN_CONTROL_INVALID', '', '检查运行操作及必要参数');
      const run = ledger.get(id);
      if (schedule) engine.enqueue(run, buildPlan(run.workflow, registry, library));
      return run;
    });
    app.post<{ Params: { id: string }; Body: { targets?: string[] } }>('/api/runs/:id/force', (req, reply) => {
      limitDocument(req.body);
      const previous = ledger.get(req.params.id);
      const targets = req.body?.targets;
      if (!Array.isArray(targets) || !targets.length || targets.length > 80 || targets.some((item) => typeof item !== 'string')) {
        fail('RUN_TARGET', '/targets', '请选择一个或多个主画布节点');
      }
      const workflow = sliceWorkflow(previous.workflow, targets);
      const graph = buildPlan(workflow, registry, library);
      const run = ledger.create(workflow, previous.layout, { ...previous.schedule ?? defaultSchedule(), bypassCache: targets });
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
            if (!ledger.events(id, cursor).length) { stream.end('event: done\ndata:{}\n\n'); return; }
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
