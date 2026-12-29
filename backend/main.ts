
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './server.ts';
import { frontend, localDatabase, localPort } from './settings.ts';

if (!existsSync(join(frontend, 'index.html'))) {
  throw new Error('未找到前端构建，请先执行 npm run build。');
}
const database = localDatabase(process.env.WORKBENCH_DB);
const port = localPort(process.env.WORKBENCH_PORT);
const { app, host, diagnostics } = await createApp({ database });
try {
  const address = await app.listen({ host, port });
  console.log('科研工作台 ' + address, diagnostics);
} catch (error) {
  await app.close();
  throw error;
}
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.close();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
