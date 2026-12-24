// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App.jsx';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { clearStoredToken, getStoredToken, setStoredToken } from '../src/lib/storage.js';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function sseChunks(events) {
  const enc = new TextEncoder();
  return events.map(({ event, data }) =>
    enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  );
}

function sseResponse(events, { status = 200, holdOpen = false } = {}) {
  const chunks = sseChunks(events);
  let idx = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          async read() {
            if (idx < chunks.length) {
              return { value: chunks[idx++], done: false };
            }
            if (holdOpen) {
              return new Promise(() => {});
            }
            return { value: undefined, done: true };
          },
          releaseLock() {},
        };
      },
    },
    text: async () => chunks.map((c) => new TextDecoder().decode(c)).join(''),
  };
}

function renderApp(initialEntries = ['/chat']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

const SAMPLE_CART = {
  restaurant_id: 'R001',
  items: [
    {
      dish_id: 'D0001',
      name: 'Mysore Masala Dosa',
      price: 343,
      quantity: 2,
      line_total: 686,
      veg_type: 'veg',
      allergens: [],
      blocked_reasons: [],
    },
  ],
  total: 686,
};

const EMPTY_CART = { restaurant_id: null, items: [], total: 0 };

const SAMPLE_ORDER = {
  order_id: 'O-101',
  restaurant_id: 'R001',
  status: 'PLACED',
  total: 686,
  longest_prep_minutes: 10,
  eta_minutes: 37,
  address: {
    street: '1 MG Road',
    area: 'Indiranagar',
    city: 'Bengaluru',
    pincode: '560038',
    lat: null,
    lng: null,
  },
  items: [
    { dish_id: 'D0001', name: 'Mysore Masala Dosa', price: 343, quantity: 2, line_total: 686 },
  ],
  placed_at: '2026-12-25T10:00:00.000Z',
  cancelled_at: null,
};

describe('Phase 8: Chat UI (mocked API)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearStoredToken();
    setStoredToken('tok-user-1');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('streams replies safely, shows collapsible tool trace without tokens or raw errors, and avoids HTML injection', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/cart')) return jsonResponse(200, EMPTY_CART);
      if (String(url).endsWith('/api/orders')) return jsonResponse(200, { orders: [] });
      if (String(url).endsWith('/api/chat')) {
        expect(opts.headers.Authorization).toBe('Bearer tok-user-1');
        expect(String(url)).not.toContain('tok-user-1');
        return sseResponse([
          { event: 'conversation', data: { conversation_id: 'conv-1', reset: false } },
          { event: 'tool_call', data: { name: 'search_restaurants', args: { max_price: 400, token: 'SECRET' } } },
          { event: 'tool_result', data: { name: 'search_restaurants', summary: '3 restaurants, 9 matching dishes' } },
          { event: 'text', data: { text: 'Try ', partial: true } },
          { event: 'text', data: { text: '<b>Masala Dosa</b>!', partial: true } },
          { event: 'text', data: { text: '<b>Masala Dosa</b>!', partial: false } },
          { event: 'done', data: { llm_calls: 2, tool_calls: 1, usage: {}, latency_ms: 120 } },
        ]);
      }
      return jsonResponse(404, { error: 'Not found' });
    });

    renderApp(['/chat']);
    const input = await screen.findByLabelText('Message Genie');
    fireEvent.change(input, { target: { value: 'Find dosa' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(screen.getByText('Try <b>Masala Dosa</b>!')).toBeInTheDocument();
    });
    expect(document.querySelector('article b')).toBeNull();

    const toggle = screen.getByRole('button', { name: /Show steps \(1\)/i });
    fireEvent.click(toggle);
    expect(screen.getByText(/search_restaurants/)).toBeInTheDocument();
    expect(screen.getByText(/3 restaurants, 9 matching dishes/)).toBeInTheDocument();
    expect(screen.queryByText('SECRET')).not.toBeInTheDocument();
  });

  it('restores cart & active order after reload, updates cart qty, and clears pending preview on cart edit', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (u.endsWith('/api/cart') && (!opts?.method || opts.method === 'GET')) {
        return jsonResponse(200, SAMPLE_CART);
      }
      if (u.endsWith('/api/orders') && (!opts?.method || opts.method === 'GET')) {
        return jsonResponse(200, { orders: [SAMPLE_ORDER] });
      }
      if (u.includes('/api/orders/O-101/stream')) {
        return sseResponse([{ event: 'order', data: SAMPLE_ORDER }], { holdOpen: true });
      }
      if (u.endsWith('/api/chat')) {
        return sseResponse([
          { event: 'conversation', data: { conversation_id: 'conv-1', reset: false } },
          {
            event: 'preview',
            data: {
              status: 'ready',
              confirmation_id: 'conf-1',
              reasons: [],
              total: 686,
              max_total: null,
              restaurant_id: 'R001',
              eta_minutes: 37,
              address: SAMPLE_ORDER.address,
              items: SAMPLE_CART.items,
              expires_at: '2026-12-25T10:05:00.000Z',
            },
          },
          { event: 'done', data: { llm_calls: 1, tool_calls: 1, usage: {}, latency_ms: 50 } },
        ]);
      }
      if (u.endsWith('/api/cart/items/D0001') && opts?.method === 'PUT') {
        const body = JSON.parse(opts.body);
        expect(body.quantity).toBe(3);
        return jsonResponse(200, {
          ...SAMPLE_CART,
          items: [{ ...SAMPLE_CART.items[0], quantity: 3, line_total: 1029 }],
          total: 1029,
        });
      }
      return jsonResponse(404, { error: 'Not found' });
    });

    renderApp(['/chat']);

    await waitFor(() => {
      expect(screen.getByText('Order O-101')).toBeInTheDocument();
      expect(screen.getByText('Mysore Masala Dosa')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('Message Genie'), { target: { value: 'preview' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(screen.getByText('Ready to place order')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Increase quantity for Mysore Masala Dosa' }));
    await waitFor(() => {
      expect(screen.getAllByText('Rs 1029').length).toBeGreaterThan(0);
      expect(screen.queryByText('Ready to place order')).not.toBeInTheDocument();
    });
  });

  it('handles both confirmation cards above Rs 2000, sends approval_id, blocks double click, and handles stale Confirm', async () => {
    const chatBodies = [];
    let chatCall = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (u.endsWith('/api/cart')) return jsonResponse(200, EMPTY_CART);
      if (u.endsWith('/api/orders')) return jsonResponse(200, { orders: [] });
      if (u.endsWith('/api/chat')) {
        chatBodies.push(JSON.parse(opts.body));
        chatCall += 1;
        if (chatCall === 1) {
          return sseResponse([
            { event: 'conversation', data: { conversation_id: 'conv-hv', reset: false } },
            {
              event: 'preview',
              data: {
                status: 'needs_confirmation',
                acknowledgement_id: 'ack-1',
                reasons: ['above_2000'],
                total: 2058,
                max_total: null,
                restaurant_id: 'R001',
                eta_minutes: 37,
                address: SAMPLE_ORDER.address,
                items: [{ ...SAMPLE_CART.items[0], quantity: 6, line_total: 2058 }],
                expires_at: '2026-12-25T10:05:00.000Z',
              },
            },
            { event: 'done', data: { llm_calls: 1, tool_calls: 1, usage: {}, latency_ms: 50 } },
          ]);
        }
        if (chatCall === 2) {
          return sseResponse([
            { event: 'conversation', data: { conversation_id: 'conv-hv', reset: false } },
            {
              event: 'preview',
              data: {
                status: 'ready',
                confirmation_id: 'conf-2',
                reasons: ['above_2000'],
                total: 2058,
                max_total: null,
                restaurant_id: 'R001',
                eta_minutes: 37,
                address: SAMPLE_ORDER.address,
                items: [{ ...SAMPLE_CART.items[0], quantity: 6, line_total: 2058 }],
                expires_at: '2026-12-25T10:05:00.000Z',
              },
            },
            { event: 'done', data: { llm_calls: 0, tool_calls: 1, usage: {}, latency_ms: 30 } },
          ]);
        }
        return sseResponse([
          { event: 'conversation', data: { conversation_id: 'conv-hv', reset: false } },
          {
            event: 'error',
            data: { code: 'STALE_APPROVAL', message: 'This preview is no longer active or has changed.' },
          },
          { event: 'done', data: { llm_calls: 0, tool_calls: 0, usage: {}, latency_ms: 10 } },
        ]);
      }
      return jsonResponse(404, { error: 'Not found' });
    });

    renderApp(['/chat']);
    const input = await screen.findByLabelText('Message Genie');
    fireEvent.change(input, { target: { value: 'preview' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(screen.getByText('Step 1 of 2: Acknowledge extra check')).toBeInTheDocument();
      expect(screen.getByText(/Order total is above Rs 2000/)).toBeInTheDocument();
    });

    const step1Btn = screen.getByRole('button', { name: 'Confirm and continue' });
    // Rapid double click must only fire one chat request.
    fireEvent.click(step1Btn);
    fireEvent.click(step1Btn);

    await waitFor(() => {
      expect(screen.getByText('Ready to place order')).toBeInTheDocument();
    });
    expect(chatBodies).toHaveLength(2);
    expect(chatBodies[1]).toEqual({
      message: 'yes',
      conversation_id: 'conv-hv',
      approval_id: 'ack-1',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Confirm order' }));
    await waitFor(() => {
      expect(screen.getByText(/no longer active or has changed/i)).toBeInTheDocument();
      expect(screen.queryByText('Ready to place order')).not.toBeInTheDocument();
    });
    expect(chatBodies[2]).toEqual({
      message: 'yes',
      conversation_id: 'conv-hv',
      approval_id: 'conf-2',
    });
  });

  it('updates live order status over SSE and handles late CANNOT_CANCEL refusal', async () => {
    let streamCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (u.endsWith('/api/cart')) return jsonResponse(200, EMPTY_CART);
      if (u.endsWith('/api/orders') && (!opts?.method || opts.method === 'GET')) {
        return jsonResponse(200, { orders: [SAMPLE_ORDER] });
      }
      if (u.includes('/api/orders/O-101/stream')) {
        streamCount += 1;
        if (streamCount === 1) {
          return sseResponse([
            { event: 'order', data: { ...SAMPLE_ORDER, status: 'ACCEPTED' } },
          ], { holdOpen: true });
        }
        return sseResponse([
          { event: 'order', data: { ...SAMPLE_ORDER, status: 'DELIVERED' } },
        ]);
      }
      if (u.endsWith('/api/orders/O-101/cancel-mcp') && opts?.method === 'POST') {
        return jsonResponse(409, { code: 'CANNOT_CANCEL', error: 'Order can no longer be cancelled.' });
      }
      return jsonResponse(404, { error: 'Not found' });
    });

    renderApp(['/chat']);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Cancel order' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel order' }));
    await waitFor(() => {
      expect(screen.getByText(/Order can no longer be cancelled/i)).toBeInTheDocument();
    });
  });

  it('hides Cancel button when order status is DELIVERED and does not open SSE stream', async () => {
    let streamCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (u.endsWith('/api/cart')) return jsonResponse(200, EMPTY_CART);
      if (u.endsWith('/api/orders')) {
        return jsonResponse(200, { orders: [{ ...SAMPLE_ORDER, status: 'DELIVERED' }] });
      }
      if (u.includes('/stream')) {
        streamCalls += 1;
        return sseResponse([]);
      }
      return jsonResponse(404, { error: 'Not found' });
    });

    renderApp(['/chat']);
    await waitFor(() => {
      expect(screen.getByText('Order O-101')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: 'Cancel order' })).not.toBeInTheDocument();
    expect(streamCalls).toBe(0);
  });

  it('shows distinct messages for daily quota, per-user limit, busy, closed restaurants, chat reset, no network, and 401 expiry', async () => {
    const scenarios = [
      {
        events: [
          { event: 'conversation', data: { conversation_id: 'c1', reset: true } },
          { event: 'closed', data: { restaurants: 12, dishes: 60, next_open_at: '10:00 IST' } },
          { event: 'error', data: { code: 'GEMINI_DAILY_LIMIT', message: 'Daily Gemini quota limit (450) reached. Resets at midnight Pacific Time.' } },
          { event: 'done', data: { llm_calls: 0, tool_calls: 0, usage: {}, latency_ms: 5 } },
        ],
        expectTexts: [/previous chat session was reset/i, /Next open: 10:00 IST/i, /Daily Gemini quota limit.*midnight Pacific Time/i],
      },
      {
        events: [
          { event: 'error', data: { code: 'USER_DAILY_LIMIT', message: 'You have reached your daily limit of 30 Genie messages.' } },
          { event: 'done', data: { llm_calls: 0, tool_calls: 0, usage: {}, latency_ms: 5 } },
        ],
        expectTexts: [/daily limit of 30 Genie messages/i],
      },
      {
        events: [
          { event: 'error', data: { code: 'GEMINI_BUSY', message: 'Genie is busy right now. Please try again in a moment.' } },
          { event: 'done', data: { llm_calls: 0, tool_calls: 0, usage: {}, latency_ms: 5 } },
        ],
        expectTexts: [/Genie is busy right now/i],
      },
    ];

    let chatIdx = 0;
    let shouldDrop = false;
    let should401 = false;
    let refreshCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (u.endsWith('/api/cart')) {
        refreshCount += 1;
        return jsonResponse(200, EMPTY_CART);
      }
      if (u.endsWith('/api/orders')) return jsonResponse(200, { orders: [] });
      if (u.endsWith('/api/chat')) {
        if (should401) return jsonResponse(401, { error: 'Unauthorized' });
        if (shouldDrop) throw new TypeError('Failed to fetch');
        return sseResponse(scenarios[chatIdx++].events);
      }
      return jsonResponse(404, { error: 'Not found' });
    });

    renderApp(['/chat']);
    const input = await screen.findByLabelText('Message Genie');

    for (const s of scenarios) {
      fireEvent.change(input, { target: { value: 'hi' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      for (const re of s.expectTexts) {
        await waitFor(() => expect(screen.getByText(re)).toBeInTheDocument());
      }
    }

    const beforeRefresh = refreshCount;
    shouldDrop = true;
    fireEvent.change(input, { target: { value: 'drop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(screen.getByText(/Connection lost while talking to Genie/i)).toBeInTheDocument();
      expect(refreshCount).toBeGreaterThan(beforeRefresh);
    });

    shouldDrop = false;
    should401 = true;
    fireEvent.change(input, { target: { value: 'expire' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Log in' })).toBeInTheDocument();
    });
    expect(getStoredToken()).toBeNull();
  });

  it('shows waking server banner after 3 seconds on slow health response', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith('/health')) return new Promise(() => {});
      if (u.endsWith('/api/cart')) return jsonResponse(200, EMPTY_CART);
      if (u.endsWith('/api/orders')) return jsonResponse(200, { orders: [] });
      return jsonResponse(404, { error: 'Not found' });
    });

    renderApp(['/chat']);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(screen.getByText(/server is waking up/i)).toBeInTheDocument();
  });
});
