
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../backend/server.ts';
import { builtinProvider } from '../backend/executors/builtins.ts';
import { root } from '../backend/settings.ts';

const program = [
  process.env.WORKBENCH_CHROMIUM,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((file) => file && existsSync(file));
if (!program) throw new Error('请通过 WORKBENCH_CHROMIUM 指向本机 Chromium 浏览器。');

const directory = join(root, '.local');
mkdirSync(directory, { recursive: true });
const scratch = mkdtempSync(join(directory, 'browser-'));
const gate = Promise.withResolvers<void>();
const { app, host } = await createApp({
  database: join(scratch, 'browser.sqlite'), quiet: true,
  provider: {
    ...builtinProvider,
    resolve(operation, revisionId) {
      const executor = builtinProvider.resolve(operation, revisionId);
      if (operation !== 'mock-agent' || !executor) return executor;
      return { ...executor, async finish(handle) { await gate.promise; return executor.finish(handle); } };
    },
  },
});
const url = await app.listen({ host, port: 0 });
const profile = join(scratch, 'profile');
const browser = spawn(program, [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-gpu',
  '--window-size=1460,940', 'about:blank',
], { stdio: 'ignore', windowsHide: true });
async function until<T>(label: string, read: () => T | Promise<T>, timeout = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await wait(30);
  }
  throw new Error('浏览器等待超时：' + label);
}

let websocket: WebSocket | undefined;
try {
  const portFile = join(profile, 'DevToolsActivePort');
  const port = await until('DevTools', () => existsSync(portFile) && readFileSync(portFile, 'utf8').split(/\s+/)[0]);
  const devtools = 'http://127.0.0.1:' + port;
  const tabs = await (await fetch(devtools + '/json/list')).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const tab = tabs.find((target) => target.type === 'page');
  assert.ok(tab);
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  websocket = socket;
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('浏览器 DevTools 无法建立连接')), { once: true });
  });

  let serial = 0;
  const browserErrors: string[] = [];
  socket.addEventListener('message', (message) => {
    const report = JSON.parse(String(message.data));
    if (report.method === 'Runtime.exceptionThrown') browserErrors.push(JSON.stringify(report.params.exceptionDetails));
  });
  type CdpReply = { id?: number; error?: { message: string }; result?: unknown };
  function send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      function receive(message: MessageEvent) {
        const response = JSON.parse(String(message.data)) as CdpReply;
        if (response.id !== id) return;
        socket.removeEventListener('message', receive);
        clearTimeout(timeout);
        if (response.error) reject(new Error(response.error.message));
        else resolve(response.result as T);
      }
      const timeout = setTimeout(() => {
        socket.removeEventListener('message', receive);
        reject(new Error('DevTools 请求超时 ' + method));
      }, 5000);
      socket.addEventListener('message', receive);
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate<T>(expression: string): Promise<T> {
    const evaluated = await send<{ result: { value: T }; exceptionDetails?: unknown }>('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (evaluated.exceptionDetails) throw new Error(JSON.stringify(evaluated.exceptionDetails));
    return evaluated.result.value;
  }
  function click(label: string) {
    return evaluate<boolean>('(() => { const button = [...document.querySelectorAll("button")].find((b) => b.innerText.trim()==='
      + JSON.stringify(label) + '); if (!button || button.disabled) return false; button.click(); return true; })()');
  }
  const contains = (text: string) => evaluate<boolean>('document.body.innerText.includes(' + JSON.stringify(text) + ')');

  await send('Runtime.enable');
  await send('Page.navigate', { url });
  await until('React Flow 渲染四个节点', () => evaluate<boolean>(
    'document.querySelectorAll(".react-flow__node").length === 4 && document.querySelectorAll(".react-flow__edge").length === 3',
  ));
  await evaluate<boolean>(`(() => {
    const editor = document.getElementById("graph-json");
    const graph = JSON.parse(editor.value);
    graph.nodes[0].config.value.channel = "browser-check";
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, JSON.stringify(graph));
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  assert.equal(await click('验证并预览'), true);
  await until('后端编译成功提示', () => contains('图已通过后端编译'));
  assert.equal(await click('运行草稿'), true);
  await until('模拟节点开始且游标存在', () => evaluate<boolean>(
    'document.querySelector(".timeline ol").innerText.includes("模拟 Agent 处理合成 JSON") && document.querySelector(".timeline-tools").innerText.includes("#")',
  )).catch(async (error: unknown) => {
    console.error(await evaluate<string>('document.body.innerText'));
    throw error;
  });
  assert.equal(await click('断开'), true);
  await until('浏览器事件断开', () => contains('已断开'));
  gate.resolve();
  await until('断线期间服务端继续完成运行', () => evaluate<boolean>(
    'fetch("/api/runs").then(response => response.json()).then(runs => runs[0]?.state === "COMPLETED")',
  ));
  assert.equal(await contains('记录已同步'), false);
  assert.equal(await click('连接'), true);
  await until('SSE 补回运行终态及结果', () => evaluate<boolean>(
    'document.body.innerText.includes("记录已同步") && document.querySelector(".details pre")?.innerText.includes("browser-check")',
  ));
  assert.equal(await evaluate<number>('document.querySelectorAll("[data-state=COMPLETED]").length'), 4);
  await until('三条连线的画布标签已交付', () => evaluate<boolean>(
    '[...document.querySelectorAll(".react-flow__edge-text")].filter(label => label.textContent === "已交付").length === 3',
  )).catch(async (error: unknown) => {
    console.error(await evaluate<string>('document.querySelector(".react-flow__edges")?.innerHTML.slice(0, 4500)'));
    console.error(await evaluate<string>('document.querySelector(".timeline ol").innerText'));
    throw error;
  });
  const sequence = await evaluate<string[]>('[...document.querySelectorAll(".event-id")].map(el => el.innerText)');
  assert.equal(sequence.length, new Set(sequence).size);

  await send('Page.reload');
  await until('刷新后历史可选择', () => evaluate<boolean>('Boolean(document.querySelector(".history-item"))'));
  assert.equal(await evaluate<boolean>('document.querySelector(".history-item").click(); true'), true);
  await until('历史运行及结果可查看', () => evaluate<boolean>(
    'document.querySelector(".run-state")?.innerText === "已完成" && document.querySelector(".details pre")?.innerText.includes("fieldCount")',
  ));
  assert.equal(await click('组件构建 B'), true);
  assert.equal(await click('新建双 Agent 组件'), true);
  await until('组件画布显示原生边界和三个内部节点', () => evaluate<boolean>(
    'document.querySelector(".graph-head h2")?.innerText === "双 Agent 评阅" && document.querySelectorAll(".react-flow__node").length >= 8',
  ));
  assert.equal(await click('发布修订'), true);
  await until('组件发布成功', () => contains('已发布 双 Agent 评阅'));
  assert.equal(await click('返回草稿'), true);
  await until('主草稿重新显示', () => evaluate<boolean>('document.querySelector(".graph-head h2")?.innerText === "合成记录处理"'));
  await evaluate<boolean>(
    'document.querySelector(\'.react-flow__node[data-id="agent"]\').dispatchEvent(new MouseEvent("click", {bubbles:true})); true',
  );
  await until('统一 Agent 可切换到固定组件', () => evaluate<boolean>(
    'document.querySelector(\'select[aria-label="Agent 实现"]\')?.options.length === 2',
  ));
  await evaluate<boolean>(
    '(() => { const item = document.querySelector(\'select[aria-label="Agent 实现"]\'); item.selectedIndex = 1; item.dispatchEvent(new Event("change", {bubbles:true})); return true; })()',
  );
  await until('切换时保留三条原有连线', () => evaluate<boolean>(
    'document.body.innerText.includes("实现已切换，保留端口和连线") && document.querySelectorAll(".react-flow__edge").length === 3',
  ));
  await evaluate<boolean>(
    '(() => { const button = [...document.querySelectorAll(".palette button")].find((el) => el.querySelector("span")?.textContent === "文本配置"); if (!button || button.disabled) throw new Error("配置电池按钮不可用"); button.click(); return true; })()',
  );
  await until('配置电池显示端口', () => evaluate<boolean>('document.querySelectorAll(".react-flow__node").length === 5')).catch(async (error: unknown) => {
    console.error(await evaluate<string>('document.querySelector(".graph-head")?.innerText + " / canvas " + document.querySelectorAll(".react-flow__node").length + " / " + document.querySelector(".inspector")?.innerText'));
    console.error(browserErrors.slice(-2));
    throw error;
  });
  await evaluate<boolean>(
    '(() => { const card = [...document.querySelectorAll(".react-flow__node")].find((el) => el.querySelector("strong")?.textContent === "文本配置"); card.querySelector("details").open = true; return true; })()',
  );
  await until('配置文本框实际获得焦点', () => evaluate<boolean>(
    '(() => { const input = document.querySelector(\'input[aria-label="文本配置 value"]\'); input.focus(); return input === document.activeElement; })()',
  ));
  await send('Input.insertText', { text: '浏览器共享参数' });
  await until('配置文本已接受键盘输入', () => evaluate<boolean>(
    'document.querySelector(\'input[aria-label="文本配置 value"]\')?.value === "浏览器共享参数"',
  ));
  const geometry = '(() => { const nodes = [...document.querySelectorAll(".react-flow__node")]; const card = nodes.find((el) => el.querySelector("strong")?.textContent === "文本配置"); const agent = nodes.find((el) => el.getAttribute("data-id") === "agent"); const center = (el) => { const r = el.getBoundingClientRect(); const x = r.x+r.width/2, y = r.y+r.height/2; return { x, y, hit: document.elementFromPoint(x, y)?.className, handle: el.className }; }; return { from: center(card.querySelector(".source")), to: center(agent.querySelector(\'.target[data-handleid="label"]\')) }; })()';
  type Position = { x: number; y: number; hit: string; handle: string };
  let observed = '';
  const position = await until('源和目标端口可接收指针', async () => {
    const result = await evaluate<{ from: Position; to: Position }>(geometry);
    const signature = JSON.stringify(result);
    if (result.from.hit === result.from.handle && result.to.hit === result.to.handle && signature === observed) return result;
    observed = signature;
    return undefined;
  }).catch((error: unknown) => { console.error(observed); throw error; });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: position.from.x, y: position.from.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: position.from.x, y: position.from.y, button: 'left', buttons: 1, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: position.from.x + 12, y: position.from.y, buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: position.to.x, y: position.to.y, buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: position.to.x, y: position.to.y, button: 'left', buttons: 0, clickCount: 1 });
  await until('拖拽创建第四条配置连线', () => evaluate<boolean>('document.querySelectorAll(".react-flow__edge").length === 4')).catch(async (error: unknown) => {
    console.error(position, await evaluate(geometry), await evaluate('document.querySelector("[role=alert]")?.textContent'));
    throw error;
  });
  assert.equal(await click('运行草稿'), true);
  await until('双 Agent 复合执行产生父子路径和配置输出', () => evaluate<boolean>(
    'document.querySelector(".run-state")?.innerText === "已完成" && document.querySelector(".timeline ol").innerText.includes("agent / verify") && document.querySelector(".details pre")?.innerText.includes("浏览器共享参数")',
  )).catch(async (error: unknown) => {
    console.error(await evaluate<string>('document.querySelector(".run-state")?.innerText + " / " + document.querySelector(".inspector")?.innerText + " / " + document.querySelector(".timeline ol")?.innerText.slice(0, 1500)'));
    throw error;
  });
  await evaluate<boolean>(
    '(() => { const title = document.querySelector(\'.react-flow__node[data-id="agent"] .battery strong\'); return title.dispatchEvent(new MouseEvent("click", {bubbles:true, cancelable:true, detail:2})); })()',
  );
  await until('打开已有运行的固定组件子图', () => evaluate<boolean>(
    'document.querySelector(".breadcrumbs")?.innerText.includes("主画布") && [...document.querySelectorAll(".battery[data-state=COMPLETED]")].length === 3',
  )).catch(async (error: unknown) => {
    console.error(await evaluate<string>('document.querySelector(".graph-head")?.innerText + " / " + document.querySelector(".breadcrumbs")?.innerText + " / " + [...document.querySelectorAll(".battery")].map(node => node.dataset.state).join(",")'));
    console.error(browserErrors.slice(-1).map((entry) => JSON.parse(entry).exception?.description));
    throw error;
  });
  console.log('Chromium browser PASS: first-stage replay and history, dual canvases, publish, compatible Agent switch, dragged configuration link, nested execution and inspection.');
} finally {
  gate.resolve();
  websocket?.close();
  if (browser.exitCode === null && browser.pid) {
    const exited = once(browser, 'exit');
    browser.kill();
    await exited;
  }
  await app.close();
  if (dirname(realpathSync(scratch)) !== realpathSync(directory)) throw new Error('测试目录越界');
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
