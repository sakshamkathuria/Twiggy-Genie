// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App.jsx';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { clearStoredToken, setStoredToken } from '../src/lib/storage.js';
import { getTimeSuggestions } from '../src/lib/timeSuggestions.js';

function istDate(hour, minute = 0) {
  return new Date(Date.UTC(2026, 11, 26, hour, minute, 0) - (5 * 60 + 30) * 60 * 1000);
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: async () => JSON.stringify(body),
  };
}

function sseResponse(events) {
  const enc = new TextEncoder();
  const chunks = events.map(({ event, data }) =>
    enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  );
  let idx = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            if (idx < chunks.length) return { value: chunks[idx++], done: false };
            return { value: undefined, done: true };
          },
          releaseLock() {},
        };
      },
    },
    text: async () => '',
  };
}

describe('Task 4: IST time-based suggestion chips', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearStoredToken();
    setStoredToken('tok-time');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('picks appropriate meal chips across IST time bands', () => {
    expect(getTimeSuggestions(istDate(8, 30)).period).toBe('Morning (IST)');
    expect(getTimeSuggestions(istDate(13, 0)).period).toBe('Lunch (IST)');
    expect(getTimeSuggestions(istDate(17, 15)).period).toBe('Evening snacks (IST)');
    expect(getTimeSuggestions(istDate(20, 45)).period).toBe('Dinner (IST)');
    expect(getTimeSuggestions(istDate(1, 30)).period).toBe('Late night (IST)');
  });

  it('makes zero /api/chat calls until a chip is tapped, then sends chip text', async () => {
    const chatBodies = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/cart')) return jsonResponse(200, { restaurant_id: null, items: [], total: 0 });
      if (String(url).endsWith('/api/orders')) return jsonResponse(200, { orders: [] });
      if (String(url).endsWith('/api/chat')) {
        chatBodies.push(JSON.parse(opts.body));
        return sseResponse([
          { event: 'conversation', data: { conversation_id: 'c-t', reset: false } },
          { event: 'text', data: { text: 'Here are options.' } },
          { event: 'done', data: { llm_calls: 1, tool_calls: 0, usage: {}, latency_ms: 10 } },
        ]);
      }
      return jsonResponse(404, {});
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      </MemoryRouter>
    );

    await screen.findByText(/Suggestions for/i);
    expect(chatBodies).toHaveLength(0);

    const usualBtn = screen.getByRole('button', { name: 'Your usual' });
    expect(usualBtn).toBeInTheDocument();

    const firstChip = screen.getAllByRole('button').find((b) =>
      /under Rs|jain lunch|in 30 minutes|Biryani/i.test(b.textContent || '')
    );
    expect(firstChip).toBeTruthy();
    fireEvent.click(firstChip);

    await waitFor(() => {
      expect(chatBodies).toHaveLength(1);
    });
    expect(chatBodies[0].message).toBe(firstChip.textContent);
  });
});
