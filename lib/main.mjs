import { startServer } from './server.mjs';

const port = Number(process.env.PORT ?? 3000);
const file = process.env.EVENT_LOG ?? new URL('../data/events.jsonl', import.meta.url).pathname;
const { app } = await startServer({
  file,
  port,
  bootstrapData: process.env.BOOTSTRAP_FIXTURES === '1',
});
console.log(`乳品分舱交收服务已启动：http://127.0.0.1:${port}（事件日志 ${file}）`);

const shutdown = () => {
  app.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
