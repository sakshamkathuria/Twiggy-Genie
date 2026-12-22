import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';

describe('GET /health', () => {
  it('returns 200 with status ok without any .env variables set', async () => {
    const config = loadConfig({});
    const app = createApp(config);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('sets CORS Allow-Origin only to the configured WEB_ORIGIN', async () => {
    const config = loadConfig({ WEB_ORIGIN: 'https://twiggy-genie.example' });
    const app = createApp(config);

    const allowed = await request(app)
      .get('/health')
      .set('Origin', 'https://twiggy-genie.example');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://twiggy-genie.example');

    const denied = await request(app)
      .get('/health')
      .set('Origin', 'https://other-origin.example');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});
