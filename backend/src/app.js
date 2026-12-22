import express from 'express';
import cors from 'cors';

export function createApp(config) {
  const app = express();

  app.use(
    cors({
      origin(origin, callback) {
        callback(null, Boolean(origin && origin === config.WEB_ORIGIN));
      },
    })
  );

  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  return app;
}
