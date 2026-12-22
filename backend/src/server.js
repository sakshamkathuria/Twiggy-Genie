import 'dotenv/config';
import { loadConfig } from './config.js';
import { createApp } from './app.js';

const config = loadConfig(process.env);
const app = createApp(config);

const server = app.listen(config.PORT, () => {
  console.log(`Twiggy Genie backend listening on http://localhost:${config.PORT}`);
});

export { server };
