import { loadRootEnv } from '../env.js';
import { loadConfig } from '../config.js';

async function main() {
  loadRootEnv();
  const config = loadConfig(process.env);
  const apiKey =
    process.env.GOOGLE_GENAI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GEMINI_API_KEY;

  if (!apiKey) {
    throw new Error('GOOGLE_GENAI_API_KEY is not set in the root .env or environment.');
  }

  // 1. List models usable by this key (does not prove free quota).
  const listRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models`,
    {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(30_000),
    }
  );
  if (!listRes.ok) {
    const errText = await listRes.text();
    throw new Error(`Failed to list models (HTTP ${listRes.status}): ${errText.slice(0, 400)}`);
  }
  const listData = await listRes.json();
  const genModels = (listData.models ?? [])
    .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''));

  console.log(`Available generateContent models (${genModels.length}):`);
  console.log(genModels.filter((n) => /gemini/i.test(n)).join(', '));
  console.log(`Configured GEMINI_MODEL: ${config.GEMINI_MODEL}`);
  console.log(`Listed in key catalog: ${genModels.includes(config.GEMINI_MODEL)}`);

  // 2. Send ONE small tool-call request to GEMINI_MODEL.
  const t0 = Date.now();
  const probeRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Check the menu for restaurant R001 using get_menu.' }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_menu',
                description: 'Fetch the menu for a restaurant by id.',
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    restaurant_id: { type: 'STRING' },
                  },
                  required: ['restaurant_id'],
                },
              },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    }
  );

  const elapsed = Date.now() - t0;
  const probeText = await probeRes.text();
  if (!probeRes.ok) {
    console.error(`Tool-call probe FAILED (HTTP ${probeRes.status}, ${elapsed} ms). Requests sent: 1.`);
    console.error('Error:', probeText.slice(0, 600));
    process.exit(1);
  }

  const probeJson = JSON.parse(probeText);
  const parts = probeJson.candidates?.[0]?.content?.parts ?? [];
  const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
  console.log(`Tool-call probe OK (${elapsed} ms). Requests sent: 1.`);
  console.log('Function calls:', JSON.stringify(calls));
  console.log('Usage:', JSON.stringify(probeJson.usageMetadata ?? {}));
}

main().catch((err) => {
  console.error('genie:models failed:', err.message);
  process.exit(1);
});
