
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const outputContains = (text: string) => evaluate<boolean>(
    '(() => { const details=document.querySelector(".output-details"); if(!details) return false;' +
    'if(!details.open)details.querySelector("summary").click();return details.querySelector("pre").innerText.includes(' + JSON.stringify(text) + '); })()',
  );
  async function screenshot(name: string) {
    if (process.env.GH4AI_REVIEW_IMAGES !== '1') return;
    const shot = await send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(directory, name + '.png'), Buffer.from(shot.data, 'base64'));
  }

  await send('Runtime.enable');
  await send('Page.navigate', { url });
  await until('React Flow 渲染四个节点', () => evaluate<boolean>(
    'document.querySelectorAll(".react-flow__node").length === 4 && document.querySelectorAll(".react-flow__edge").length === 3',
  ));
  await until('初始视图包含所有节点', () => evaluate<boolean>(
    '(() => { const v=document.querySelector(".canvas-area").getBoundingClientRect();return [...document.querySelectorAll(".react-flow__node")].every(n=>{const r=n.getBoundingClientRect();return r.width>0&&r.left>=v.left&&r.right<=v.right&&r.top>=v.top&&r.bottom<=v.bottom});})()',
  )).catch(async (error: unknown) => {
    await screenshot('gh4ai-stage2-fit-debug');
    console.error(await evaluate('({canvas:document.querySelector(".canvas-area").getBoundingClientRect().toJSON(), viewport:document.querySelector(".react-flow__viewport")?.style.transform, nodes:[...document.querySelectorAll(".react-flow__node")].map(n=>[n.dataset.id,n.getBoundingClientRect().toJSON()])})'));
    throw error;
  });
  assert.equal(await evaluate<boolean>('document.querySelector(".inspector").hidden && document.querySelector(".shell").dataset.crt === "true"'), true);
  await screenshot('gh4ai-stage2-draft');
  assert.equal(await click('打开检查器'), true);
  const agentSettings = '.react-flow__node[data-id="agent"] .battery-details';
  await evaluate('document.querySelector(' + JSON.stringify(agentSettings) + ').open = true');
  await until('节点内可以编辑多行 Prompt', () => evaluate<boolean>(
    '(() => {const prompt=document.querySelector(\'textarea[aria-label="Agent prompt"]\'); if(!prompt)return false;prompt.focus();return prompt===document.activeElement;})()',
  ));
  await send('Input.insertText', { text: '条件一\n条件二' });
  await until('多行 Prompt 保留换行', () => evaluate<boolean>(
    'document.querySelector(\'textarea[aria-label="Agent prompt"]\')?.value === ' + JSON.stringify('条件一\n条件二'),
  ));
  await evaluate('document.querySelector(' + JSON.stringify(agentSettings) + ').open = false');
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
  assert.equal(await evaluate<string>('getComputedStyle(document.querySelector(\'.battery[data-state="RUNNING"] .battery-head\')).backgroundColor'), 'rgb(237, 192, 118)');
  assert.equal(await evaluate<boolean>('document.querySelector(\'.battery[data-state="RUNNING"] [role="progressbar"]\')?.hasAttribute("aria-valuenow")'), false);
  assert.equal(await contains('记录已同步'), false);
  assert.equal(await click('连接'), true);
  await until('SSE 补回运行终态及结果', async () => await contains('记录已同步') && await outputContains('browser-check'));
  assert.equal(await evaluate<number>('document.querySelectorAll("[data-state=COMPLETED]").length'), 4);
  await until('三条连线已渲染为单线', () => evaluate<boolean>(
    'document.querySelectorAll(\'.channel[data-delivery="DELIVERED"] .channel-solid\').length === 3',
  )).catch(async (error: unknown) => {
    console.error(await evaluate<string>('document.querySelector(".react-flow__edges")?.innerHTML.slice(0, 4500)'));
    console.error(await evaluate<string>('document.querySelector(".timeline ol").innerText'));
    throw error;
  });
  assert.equal(await evaluate<string>('getComputedStyle(document.querySelector(\'.battery[data-state="COMPLETED"] .battery-head\')).backgroundColor'), 'rgb(181, 203, 182)');
  const sequence = await evaluate<string[]>('[...document.querySelectorAll(".event-id")].map(el => el.innerText)');
  assert.equal(sequence.length, new Set(sequence).size);

  await send('Page.reload');
  await until('刷新后历史可选择', () => evaluate<boolean>('Boolean(document.querySelector(".history-item"))'));
  assert.equal(await evaluate<boolean>('document.querySelector(".history-item").click(); true'), true);
  assert.equal(await click('打开检查器'), true);
  await until('历史运行及结果可查看', async () => await evaluate<boolean>('document.querySelector(".run-state")?.innerText === "已完成"') &&
    await outputContains('fieldCount'));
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
  assert.equal(await click('关闭检查器'), true);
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
  assert.equal(await click('打开检查器'), true);
  await until('双 Agent 复合执行产生父子路径和配置输出', async () => await evaluate<boolean>(
    'document.querySelector(".run-state")?.innerText === "已完成" && document.querySelector(".timeline ol").innerText.includes("agent / verify")',
  ) && await outputContains('浏览器共享参数')).catch(async (error: unknown) => {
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
  await screenshot('gh4ai-stage2-component');
  assert.equal(await click('打开检查器'), true);
  await until('子图检查器显示固定组件的输出', async () => await outputContains('浏览器共享参数') &&
    await evaluate<boolean>('document.querySelector(".output-details summary")?.innerText === "组件输出"'));
  assert.equal(await click('关闭检查器'), true);

  assert.equal(await click('返回草稿'), true);
  assert.equal(await click('多输入汇合示例'), true);
  await until('汇合模板已加载', () => contains('多输入汇合验收'));
  const mergeBattery = '.react-flow__node[data-id="merge"] .battery';
  await until('汇合画布视口稳定', () => evaluate<boolean>(
    'Boolean(document.querySelector(' + JSON.stringify(mergeBattery) + ') && document.querySelector(".react-flow__viewport")?.style.transform.includes("scale(0."))',
  ));
  const hiddenNote = 'document.querySelector(' + JSON.stringify(mergeBattery + ' .node-note') + ')';
  assert.equal(await evaluate<string>('getComputedStyle(' + hiddenNote + ').visibility'), 'hidden');
  const check = async (name: string) => {
    assert.equal(await evaluate<boolean>('(() => { const entry=[...document.querySelectorAll(".view-options label")].find(label=>label.textContent.trim()===' +
      JSON.stringify(name) + '); if (!entry) return false; entry.querySelector("input").click(); return true; })()'), true);
  };
  const mergePins = '(() => { const card=document.querySelector(' + JSON.stringify(mergeBattery) + '); const bounds=card.getBoundingClientRect();const scale=bounds.width/card.offsetWidth;' +
    'return [...card.querySelectorAll(".port-pin")].map(el=>{const r=el.getBoundingClientRect();return [Math.round((r.x-bounds.x)/scale), Math.round((r.y-bounds.y)/scale)]}); })()';
  const oldPins = await evaluate<number[][]>(mergePins);
  await check('显示备注');
  assert.equal(await evaluate<string>('getComputedStyle(' + hiddenNote + ').visibility'), 'visible');
  assert.deepEqual(await evaluate<number[][]>(mergePins), oldPins);
  await evaluate('document.querySelector(' + JSON.stringify(mergeBattery + ' strong') + ').click()');
  assert.equal(await click('打开检查器'), true);
  await until('可编辑实例备注', () => evaluate<boolean>('(() => { const input=document.querySelector(\'input[aria-label="实例备注"]\'); if(!input) return false; input.focus();input.select();return input===document.activeElement; })()'));
  await send('Input.insertText', { text: '浏览器验收备注' });
  await until('备注更新', () => evaluate<boolean>(hiddenNote + '?.textContent === "浏览器验收备注"'));
  assert.equal(await click('删除备注'), true);
  await until('备注移除', () => evaluate<boolean>('!' + hiddenNote));
  assert.equal(await click('撤销'), true);
  await until('撤销恢复备注', () => evaluate<boolean>(hiddenNote + '?.textContent === "浏览器验收备注"'));
  assert.equal(await click('保存草稿'), true);
  assert.equal(await evaluate<string>('JSON.parse(localStorage.getItem("workbench.workflow.v1")).layout.notes.merge'), '浏览器验收备注');
  assert.equal(await click('运行草稿'), true);
  await until('汇合运行完成', () => evaluate<boolean>('document.querySelector(".run-state")?.innerText === "已完成" && document.querySelector(".timeline-tools").innerText.includes("记录已同步")'));
  const replay = await evaluate<number>(
    'fetch("/api/runs").then(r => r.json()).then(runs => fetch("/api/runs/"+runs[0].id+"/events")).then(r => r.text()).then(text => {' +
    'const ids=new Set(["sample-merge","review-merge","gate-merge"]);const state=new Map();' +
    'for(const line of text.split("\\n").filter(line=>line.startsWith("data: "))){const e=JSON.parse(line.slice(6));if(e.type!=="edge.state"||!ids.has(e.payload.edgeId))continue;' +
    'state.set(e.payload.edgeId,e.payload.state);if(e.payload.state==="TRANSFERRING"&&state.size===2&&[...state.values()].includes("DELIVERED"))return e.seq;}return 0;})',
  );
  assert.ok(replay);
  const replayButton = '[aria-label="查看事件 ' + replay + '"]';
  await evaluate('document.querySelector(' + JSON.stringify(replayButton) + ').click()');
  await until('同一汇合节点三种边状态和已接收端口并存', () => evaluate<boolean>(
    'document.querySelector(' + JSON.stringify(mergeBattery) + ').dataset.state === "WAITING" && [' +
    '"sample-merge","review-merge","gate-merge"].map(id=>document.querySelector(\'.react-flow__edge[data-id="\'+id+\'"] .channel\').dataset.delivery).sort().join() === "DELIVERED,TRANSFERRING,WAITING" && ' +
    'document.querySelectorAll(' + JSON.stringify(mergeBattery + ' [data-received]') + ').length===1',
  ));
  assert.equal(await evaluate<string>('getComputedStyle(document.querySelector(".channel-current")).strokeDasharray'), '9px, 7px');
  await check('减少动效');
  assert.equal(await evaluate<string>('getComputedStyle(document.querySelector(".channel-current")).animationName'), 'none');
  await check('CRT 滤镜');
  assert.equal(await evaluate<boolean>('getComputedStyle(document.querySelector(".battery-head")).backgroundImage.split(",").every(layer=>layer.trim()==="none")'), true);
  assert.equal(await evaluate<number>('document.querySelectorAll(".channel-current").length'), 1);
  await check('CRT 滤镜');
  assert.equal(await click('关闭检查器'), true);
  await screenshot('gh4ai-stage2-merge');
  assert.equal(await click('返回实时'), true);
  await until('返回最新事件后六条线均已抵达', () => evaluate<boolean>(
    'document.querySelectorAll(\'.channel[data-delivery="DELIVERED"]\').length === 6',
  ));
  await send('Emulation.setDeviceMetricsOverride', { width: 720, height: 900, deviceScaleFactor: 1.5, mobile: false });
  await until('720 px 高 DPI 窗口没有横向溢出', () => evaluate<boolean>(
    'innerWidth === 720 && devicePixelRatio === 1.5 && document.documentElement.scrollWidth <= innerWidth && document.querySelector(".canvas-area").clientWidth > 650',
  ));
  const toolsHeight = await evaluate<number>('document.querySelector(".canvas-tools").getBoundingClientRect().height');
  assert.equal(await click('1:1'), true);
  await until('恢复 100% 画布缩放，工具栏尺寸保持', () => evaluate<boolean>(
    'document.querySelector(".react-flow__viewport").style.transform.includes("scale(1)") && document.querySelector(".canvas-tools").getBoundingClientRect().height === ' + toolsHeight,
  ));
  await send('Emulation.clearDeviceMetricsOverride');
  assert.equal(await click('返回草稿'), true);
  assert.equal(await click('本地 CSV 求和示例'), true);
  await until('登记样例并生成四个电池', () => evaluate<boolean>(
    'document.querySelectorAll(".react-flow__node").length===4 && !!document.querySelector(\'[data-id="csv-program"]\')',
  ));
  assert.equal(await click('工具库'), true);
  await until('已发布的固定工具', () => evaluate<boolean>('!!document.querySelector(".local-list button")'));
  await evaluate('document.querySelector(".local-list button").click()');
  await until('显示工具契约', () => contains('工具合同与指纹'));
  const draggedTool = await evaluate<boolean>(
    '(() => { const from = [...document.querySelectorAll(".local-panel button")].find(b => b.innerText==="放入画布");' +
    'const to=document.querySelector(".canvas-area .react-flow"); if(!from?.draggable||!to)return false;const transfer=new DataTransfer();' +
    'from.dispatchEvent(new DragEvent("dragstart",{bubbles:true,dataTransfer:transfer}));const box=to.getBoundingClientRect();' +
    'to.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:box.left+180,clientY:box.top+140}));return true;})()',
  );
  assert.equal(draggedTool, true);
  await until('固定工具拖入画布', () => evaluate<boolean>('document.querySelectorAll(".react-flow__node").length===5'));
  await screenshot('gh4ai-stage3-tools');
  assert.equal(await click('关闭目录'), true);
  assert.equal(await click('本地 CSV 求和示例'), true);
  await until('恢复干净示例', () => evaluate<boolean>('document.querySelectorAll(".react-flow__node").length===4'));
  await evaluate('document.querySelector(\'[data-id="csv-input"] .battery-head strong\').click()');
  await click('打开检查器');
  assert.equal(await click('选择已登记数据'), true);
  await until('数据目录列出源数据', () => evaluate<boolean>('!!document.querySelector(".local-list button")'));
  await evaluate('document.querySelector(".local-list button").click()');
  await until('显示数据完整路径', () => evaluate<boolean>('document.querySelector(".local-detail code")?.textContent.endsWith("numbers.csv")'));
  assert.equal(await click('绑定此版本'), true);
  assert.equal(await click('运行草稿'), true);
  await until('真实 Python 执行完成', () => evaluate<boolean>('document.querySelector(".run-state")?.innerText==="已完成"'), 20_000);
  await evaluate('document.querySelector(\'[data-id="csv-program"] .battery-head strong\').click()');
  await click('打开检查器');
  await until('显示程序执行证据', () => evaluate<boolean>('!!document.querySelector(\'[data-program-state="executed"]\')'));
  assert.equal(await click('查看本地日志'), true);
  await until('实测结果为 9', () => evaluate<boolean>('document.querySelector(".program-evidence pre")?.textContent.includes(\'"total": 9\')'));
  await evaluate('document.querySelectorAll(".data-ref button")[1].click()');
  await until('托管成果可定位', () => evaluate<boolean>('document.querySelector(".local-detail")?.textContent.includes("托管成果")'));
  assert.equal(await click('保护此版本'), true);
  await until('保护状态已更新', () => contains('解除保护'));
  assert.equal(await click('关闭目录'), true);
  await screenshot('gh4ai-stage3-program');
  assert.equal(await click('返回草稿'), true);
  assert.equal(await click('运行草稿'), true);
  await until('重复运行完成', () => evaluate<boolean>('document.querySelector(".run-state")?.innerText==="已完成"'), 20_000);
  await evaluate('document.querySelector(\'[data-id="csv-program"] .battery-head strong\').click()');
  await click('打开检查器');
  await until('显示缓存命中和原尝试', () => evaluate<boolean>(
    '!!document.querySelector(\'[data-program-state="hit"]\') && document.querySelector(".program-evidence").textContent.includes("来源尝试")',
  ));
  await send('Emulation.setDeviceMetricsOverride', { width: 720, height: 900, deviceScaleFactor: 1.5, mobile: false });
  assert.equal(await click('本地数据'), true);
  await until('窄窗口可以查阅数据目录', () => evaluate<boolean>(
    '(() => { const panel=document.querySelector(".local-panel"); return innerWidth===720 && !!panel?.querySelector(".local-list button") && panel.getBoundingClientRect().right <= innerWidth; })()',
  ));
  assert.equal(await click('关闭目录'), true);
  await send('Emulation.clearDeviceMetricsOverride');
  assert.equal(await click('返回草稿'), true);
  assert.equal(await click('持久调度示例'), true);
  await until('调度示例包含审批和 Agent', () => evaluate<boolean>(
    'document.querySelectorAll(".react-flow__node").length===6 && !!document.querySelector(\'[data-id="review-agent"] .battery-head strong\')',
  ));
  await evaluate('document.querySelector(\'[data-id="review-agent"] .battery-head strong\').click()');
  assert.equal(await click('设为断点'), true);
  await evaluate('(() => {const box=[...document.querySelectorAll("summary")].find(el=>el.innerText==="调度设置"); box.click();' +
    'const select=document.querySelector(\'select[aria-label="模拟额度读数"]\'); select.value="low"; select.dispatchEvent(new Event("change",{bubbles:true}));})()');
  const phase = (label: string) => evaluate<boolean>('document.querySelector(".run-state")?.innerText===' + JSON.stringify(label));
  assert.equal(await click('运行草稿'), true);
  await until('实际程序提交后进入人工审批', () => phase('待人工审批'), 20_000);
  await until('人工审批操作可见', () => contains('通过审批'));
  await screenshot('gh4ai-stage4-approval');
  assert.equal(await click('暂停'), true);
  await until('安全暂停已保存', () => phase('已暂停'));
  await send('Page.reload');
  await until('重新打开暂停运行的历史', () => evaluate<boolean>(
    '(() => {const entry=[...document.querySelectorAll(".history-item")].find(el=>el.textContent.includes("持久调度与人工审批")); if(!entry)return false;entry.click();return true;})()',
  ));
  await until('刷新后仍为已暂停', () => phase('已暂停'));
  assert.equal(await click('继续'), true);
  await until('继续后等待之前的人工审批', () => phase('待人工审批'));
  assert.equal(await click('通过审批'), true);
  await until('审批通过后命中 Agent 断点', () => phase('断点已停住'));
  assert.equal(await click('继续'), true);
  await until('模拟窗口不足停止 Agent', () => phase('待额度 · 模拟'));
  await screenshot('gh4ai-stage4-quota');
  assert.equal(await click('更新模拟额度'), true);
  await until('界面显示已确认模拟余量', () => contains('rolling 80/100'));
  assert.equal(await click('继续'), true);
  await until('额度复查后原运行完成', () => phase('已完成'));
  assert.equal(await evaluate<number>('fetch("/api/runs").then(response=>response.json()).then(runs=>runs[0].modelCalls)'), 0);
  await evaluate('document.querySelector(\'[data-id="csv-program"] .battery-head strong\').click()');
  assert.equal(await click('强制重算选中'), true);
  await until('从固定修订强制重算所选程序与依赖', () => evaluate<boolean>(
    'document.querySelector(".run-state")?.innerText==="已完成" && document.querySelectorAll(".react-flow__node").length===2',
  ), 20_000);
  assert.deepEqual(browserErrors, []);
  console.log('Chromium browser PASS: phases 1–3 regression, paused history reload, human approval, breakpoint resume, mock quota and controlled rerun.');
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
