// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App.jsx';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { clearStoredToken, setStoredToken } from '../src/lib/storage.js';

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

function renderChat() {
  return render(
    <MemoryRouter initialEntries={['/chat']}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Task 3: Voice input (en-IN) and speech output', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearStoredToken();
    setStoredToken('tok-voice');
    delete window.SpeechRecognition;
    delete window.webkitSpeechRecognition;
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('hides mic and mute buttons where browser speech APIs are unsupported', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/cart')) return jsonResponse(200, { restaurant_id: null, items: [], total: 0 });
      if (String(url).endsWith('/api/orders')) return jsonResponse(200, { orders: [] });
      return jsonResponse(404, {});
    });

    renderChat();
    await screen.findByLabelText('Message Genie');
    expect(screen.queryByRole('button', { name: /voice input/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /mute replies/i })).not.toBeInTheDocument();
  });

  it('uses en-IN, puts transcript in input without auto-sending, stops speech when mic starts, and speaks visible text only', async () => {
    let lastRecInstance = null;
    class FakeSpeechRecognition {
      constructor() {
        this.lang = '';
        this.onstart = null;
        this.onresult = null;
        this.onend = null;
        this.onerror = null;
        lastRecInstance = this;
      }
      start() {
        if (this.onstart) this.onstart();
      }
      stop() {
        if (this.onend) this.onend();
      }
      abort() {}
    }
    const cancelSpy = vi.fn();
    const speakSpy = vi.fn();
    class FakeUtterance {
      constructor(text) {
        this.text = text;
        this.lang = '';
      }
    }

    window.SpeechRecognition = FakeSpeechRecognition;
    window.speechSynthesis = { cancel: cancelSpy, speak: speakSpy };
    window.SpeechSynthesisUtterance = FakeUtterance;

    let chatCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/cart')) return jsonResponse(200, { restaurant_id: null, items: [], total: 0 });
      if (String(url).endsWith('/api/orders')) return jsonResponse(200, { orders: [] });
      if (String(url).endsWith('/api/chat')) {
        chatCalls += 1;
        return sseResponse([
          { event: 'conversation', data: { conversation_id: 'c-v', reset: false } },
          { event: 'tool_call', data: { name: 'search_restaurants', args: {} } },
          { event: 'tool_result', data: { name: 'search_restaurants', summary: 'INTERNAL TRACE' } },
          { event: 'text', data: { text: 'Masala Dosa ready.' } },
          { event: 'done', data: { llm_calls: 2, tool_calls: 1, usage: {}, latency_ms: 10 } },
        ]);
      }
      return jsonResponse(404, {});
    });

    renderChat();
    const input = await screen.findByLabelText('Message Genie');
    const micBtn = screen.getByRole('button', { name: 'Start voice input' });
    fireEvent.click(micBtn);

    expect(lastRecInstance.lang).toBe('en-IN');
    expect(cancelSpy).toHaveBeenCalled();

    // Simulate recognised Hinglish transcript — must fill input, NEVER auto-send.
    lastRecInstance.onresult({ results: [[{ transcript: 'kuch spicy veg bhejo' }]] });
    lastRecInstance.onend();
    await waitFor(() => {
      expect(input).toHaveValue('kuch spicy veg bhejo');
    });
    expect(chatCalls).toBe(0);

    // Send manually -> speaks only visible reply text, NOT tool trace!
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(speakSpy).toHaveBeenCalledTimes(1);
    });
    expect(speakSpy.mock.calls[0][0].text).toBe('Masala Dosa ready.');
    expect(speakSpy.mock.calls[0][0].lang).toBe('en-IN');

    // Muting cancels speech immediately.
    cancelSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Mute replies' }));
    expect(cancelSpy).toHaveBeenCalled();
  });
});
