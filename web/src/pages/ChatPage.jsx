import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ServerWakeBanner } from '../components/ServerWakeBanner.jsx';
import { CartPanel } from '../components/chat/CartPanel.jsx';
import { OrderCard } from '../components/chat/OrderCard.jsx';
import { PreviewCard } from '../components/chat/PreviewCard.jsx';
import { ToolTrace } from '../components/chat/ToolTrace.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import {
  apiCancelOrderViaMcp,
  apiGetCart,
  apiListOrders,
  apiRemoveCartItem,
  apiUpdateCartItem,
  streamChat,
  streamOrderStatus,
} from '../lib/api.js';
import {
  getSpeechRecognitionCtor,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speakText,
  stopSpeaking,
} from '../lib/voice.js';
import { getTimeSuggestions } from '../lib/timeSuggestions.js';

function isTerminalStatus(status) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

function makeId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatChatError(code, message) {
  if (code === 'GEMINI_DAILY_LIMIT') {
    return {
      kind: 'daily_quota',
      text: message || 'Daily Gemini quota limit reached. Please try again after the daily reset.',
    };
  }
  if (code === 'USER_DAILY_LIMIT') {
    return {
      kind: 'user_limit',
      text: message || 'You have reached your daily limit of Genie messages.',
    };
  }
  if (code === 'GEMINI_BUSY' || code === 'GEMINI_RATE_LIMITED') {
    return {
      kind: 'busy',
      text: message || 'Genie is busy right now. Please try again in a moment.',
    };
  }
  if (code === 'RESTAURANTS_CLOSED_HOURS') {
    return {
      kind: 'closed',
      text: message || 'Matching restaurants are currently closed by opening hours.',
    };
  }
  if (code === 'STALE_APPROVAL' || code === 'APPROVAL_EXPIRED') {
    return {
      kind: 'stale_approval',
      text:
        message ||
        'That preview is no longer valid or has changed. Please ask Genie to preview again.',
    };
  }
  if (code === 'CONVERSATION_BUSY') {
    return {
      kind: 'conversation_busy',
      text: message || 'A response is already in progress. Please wait for it to finish.',
    };
  }
  return {
    kind: 'error',
    text: message || 'Something went wrong. Please try again.',
  };
}

export function ChatPage() {
  const { token, waking, setWaking, handleUnauthorized, logout } = useAuth();

  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [conversationId, setConversationId] = useState(null);
  const [sending, setSending] = useState(false);
  const [waitingNote, setWaitingNote] = useState('');
  const [chatResetNotice, setChatResetNotice] = useState(false);
  const [bannerError, setBannerError] = useState(null);
  const [closedNotice, setClosedNotice] = useState(null);

  const [cart, setCart] = useState({ restaurant_id: null, items: [], total: 0 });
  const [cartBusyDishId, setCartBusyDishId] = useState(null);
  const [cartError, setCartError] = useState('');
  const [mobileCartOpen, setMobileCartOpen] = useState(false);

  const [pendingPreview, setPendingPreview] = useState(null);
  const [activeOrder, setActiveOrder] = useState(null);
  const [cancellingOrder, setCancellingOrder] = useState(false);
  const [orderCancelError, setOrderCancelError] = useState('');

  const [voiceRecSupported] = useState(() => isSpeechRecognitionSupported());
  const [voiceSynthSupported] = useState(() => isSpeechSynthesisSupported());
  const [listening, setListening] = useState(false);
  const [muted, setMuted] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  const [timeSuggestions] = useState(() => getTimeSuggestions());

  const sendingRef = useRef(false);
  const chatAbortRef = useRef(null);
  const recognitionRef = useRef(null);
  const mutedRef = useRef(false);
  const messagesEndRef = useRef(null);

  useEffect(() => {
    mutedRef.current = muted;
    if (muted) stopSpeaking();
  }, [muted]);

  const refreshCartAndOrders = useCallback(async () => {
    if (!token) return;
    try {
      const [cartData, orderData] = await Promise.all([
        apiGetCart(token, { onUnauthorized: handleUnauthorized }),
        apiListOrders(token, { onUnauthorized: handleUnauthorized }),
      ]);
      if (cartData) setCart(cartData);
      const list = orderData?.orders || [];
      if (list.length > 0) {
        const currentActive = list.find((o) => !isTerminalStatus(o.status));
        setActiveOrder((prev) => {
          if (currentActive) return currentActive;
          if (prev) {
            const updatedPrev = list.find((o) => o.order_id === prev.order_id);
            if (updatedPrev) return updatedPrev;
          }
          return list[0];
        });
      }
    } catch (err) {
      if (err?.status === 401) return;
      // Non-fatal on background refresh; surface only explicit actions or initial load errors.
    }
  }, [token, handleUnauthorized]);

  // Restore cart and active/recent order after reload.
  useEffect(() => {
    refreshCartAndOrders();
  }, [refreshCartAndOrders]);

  // Subscribe to live order status SSE (no model calls, token in headers).
  const activeOrderId = activeOrder?.order_id;
  const activeOrderStatus = activeOrder?.status;

  useEffect(() => {
    if (!token || !activeOrderId || isTerminalStatus(activeOrderStatus)) {
      return undefined;
    }

    let stopped = false;
    let reconnectTimer = null;
    let controller = new AbortController();
    let attempt = 0;

    const connect = async () => {
      if (stopped) return;
      controller = new AbortController();
      try {
        const { terminalReached } = await streamOrderStatus(token, activeOrderId, {
          onOrder: (order) => {
            if (!stopped) {
              setActiveOrder(order);
              attempt = 0;
            }
          },
          onUnauthorized: handleUnauthorized,
          signal: controller.signal,
        });
        if (!stopped && !terminalReached) {
          attempt += 1;
          const delayMs = Math.min(10_000, 1000 * attempt);
          reconnectTimer = setTimeout(connect, delayMs);
        }
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        if (err?.status === 401 || err?.status === 404) return;
        attempt += 1;
        const delayMs = Math.min(10_000, 1500 * attempt);
        reconnectTimer = setTimeout(connect, delayMs);
      }
    };

    connect();

    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      controller.abort();
    };
  }, [token, activeOrderId, activeOrderStatus, handleUnauthorized]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [messages, pendingPreview, activeOrder]);

  useEffect(() => {
    return () => {
      chatAbortRef.current?.abort();
      try {
        recognitionRef.current?.abort?.();
      } catch {
        // Ignore cleanup errors.
      }
      stopSpeaking();
    };
  }, []);

  const sendTurn = useCallback(
    async (text, { approvalId = undefined, showUserBubble = true } = {}) => {
      const trimmed = text.trim();
      if (!trimmed || sendingRef.current) return;

      sendingRef.current = true;
      setSending(true);
      setBannerError(null);
      setWaitingNote('');
      setClosedNotice(null);
      setOrderCancelError('');

      if (showUserBubble) {
        setMessages((prev) => [
          ...prev,
          { id: makeId('u'), role: 'user', text: trimmed },
        ]);
      }

      const assistantId = makeId('a');
      let streamedText = '';
      let sawPartial = false;
      let hadStreamError = false;
      let currentSteps = [];
      let receivedAnyEvent = false;

      const ensureAssistantMessage = () => {
        setMessages((prev) => {
          const exists = prev.some((m) => m.id === assistantId);
          if (exists) return prev;
          return [
            ...prev,
            { id: assistantId, role: 'assistant', text: streamedText, steps: [...currentSteps] },
          ];
        });
      };

      const updateAssistantMessage = () => {
        setMessages((prev) => {
          const exists = prev.some((m) => m.id === assistantId);
          if (!exists) {
            return [
              ...prev,
              { id: assistantId, role: 'assistant', text: streamedText, steps: [...currentSteps] },
            ];
          }
          return prev.map((m) =>
            m.id === assistantId
              ? { ...m, text: streamedText, steps: [...currentSteps] }
              : m
          );
        });
      };

      const controller = new AbortController();
      chatAbortRef.current = controller;

      try {
        await streamChat(
          token,
          {
            message: trimmed,
            conversation_id: conversationId || undefined,
            approval_id: approvalId || undefined,
          },
          {
            onSlow: setWaking,
            onUnauthorized: handleUnauthorized,
            signal: controller.signal,
            onEvent: ({ event, data }) => {
              receivedAnyEvent = true;

              if (event === 'conversation' && data?.conversation_id) {
                setConversationId(data.conversation_id);
                if (data.reset) {
                  setChatResetNotice(true);
                  setPendingPreview(null);
                }
                return;
              }

              if (event === 'waiting' && data?.message) {
                setWaitingNote(data.message);
                return;
              }

              if (event === 'tool_call' && data?.name) {
                currentSteps = [
                  ...currentSteps,
                  { name: data.name, args: data.args },
                ];
                updateAssistantMessage();
                return;
              }

              if (event === 'tool_result' && data?.name) {
                let updated = false;
                for (let i = currentSteps.length - 1; i >= 0; i -= 1) {
                  if (currentSteps[i].name === data.name && currentSteps[i].summary === undefined) {
                    currentSteps[i] = { ...currentSteps[i], summary: data.summary };
                    updated = true;
                    break;
                  }
                }
                if (!updated) {
                  currentSteps = [...currentSteps, { name: data.name, summary: data.summary }];
                }
                updateAssistantMessage();
                return;
              }

              if (event === 'cart' && data && typeof data === 'object') {
                setCart(data);
                // Any cart change invalidates a pending preview.
                setPendingPreview(null);
                return;
              }

              if (event === 'closed' && data && typeof data === 'object') {
                const openAt = data.next_open_at || 'opening hours';
                setClosedNotice(
                  `${data.dishes ?? 0} matching dishes in ${data.restaurants ?? 0} restaurants are currently closed. Next open: ${openAt}.`
                );
                return;
              }

              if (event === 'preview' && data && typeof data === 'object') {
                setPendingPreview(data);
                return;
              }

              if (event === 'order' && data && typeof data === 'object') {
                setPendingPreview(null);
                setActiveOrder(data);
                setCart({ restaurant_id: null, items: [], total: 0 });
                return;
              }

              if (event === 'text' && typeof data?.text === 'string') {
                setWaitingNote('');
                if (data.partial) {
                  sawPartial = true;
                  streamedText += data.text;
                } else if (sawPartial) {
                  if (!streamedText.endsWith(data.text)) {
                    streamedText += data.text;
                  }
                } else {
                  streamedText += data.text;
                }
                updateAssistantMessage();
                return;
              }

              if (event === 'error' && data) {
                hadStreamError = true;
                setWaitingNote('');
                const formatted = formatChatError(data.code, data.message);
                setBannerError(formatted);
                if (
                  data.code === 'STALE_APPROVAL' ||
                  data.code === 'APPROVAL_EXPIRED'
                ) {
                  setPendingPreview(null);
                  refreshCartAndOrders();
                }
                return;
              }

              if (event === 'done') {
                setWaitingNote('');
                if (currentSteps.length > 0 || streamedText) {
                  ensureAssistantMessage();
                }
                // Speak only the visible reply text (never tool traces, tokens, or raw errors).
                if (voiceSynthSupported && !mutedRef.current && streamedText.trim()) {
                  speakText(streamedText, { lang: 'en-IN' });
                }
              }
            },
          }
        );

        if (!receivedAnyEvent && !hadStreamError) {
          setBannerError({
            kind: 'network',
            text: 'The response stream ended early. Refreshing your cart and orders.',
          });
          await refreshCartAndOrders();
        }
      } catch (err) {
        if (err?.status === 401) return;
        setBannerError({
          kind: err?.kind || 'error',
          text: err?.message || 'Unable to reach Genie right now.',
        });
        // If the stream dropped or errored, refresh cart and orders instead of resending.
        if (err?.kind === 'network' || err?.kind === 'timeout') {
          await refreshCartAndOrders();
        }
      } finally {
        sendingRef.current = false;
        setSending(false);
        setWaitingNote('');
      }
    },
    [token, conversationId, handleUnauthorized, setWaking, refreshCartAndOrders]
  );

  const handleFormSubmit = async (e) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || sendingRef.current) return;
    setInput('');
    await sendTurn(trimmed);
  };

  const handleConfirmPreview = async (approvalId) => {
    if (!approvalId || sendingRef.current) return;
    await sendTurn('yes', { approvalId, showUserBubble: true });
  };

  const handleCancelPreview = () => {
    setPendingPreview(null);
    setBannerError({
      kind: 'cancelled',
      text: 'Preview cancelled. No order was placed.',
    });
  };

  const handleUpdateCartQty = async (dishId, nextQty) => {
    if (nextQty < 1 || nextQty > 50 || cartBusyDishId) return;
    setCartError('');
    setCartBusyDishId(dishId);
    try {
      const updated = await apiUpdateCartItem(token, dishId, nextQty, {
        onSlow: setWaking,
        onUnauthorized: handleUnauthorized,
      });
      setCart(updated);
      setPendingPreview(null);
    } catch (err) {
      if (err?.status === 401) return;
      setCartError(err?.message || 'Could not update item quantity.');
    } finally {
      setCartBusyDishId(null);
    }
  };

  const handleRemoveCartItem = async (dishId) => {
    if (cartBusyDishId) return;
    setCartError('');
    setCartBusyDishId(dishId);
    try {
      const updated = await apiRemoveCartItem(token, dishId, {
        onSlow: setWaking,
        onUnauthorized: handleUnauthorized,
      });
      setCart(updated);
      setPendingPreview(null);
    } catch (err) {
      if (err?.status === 401) return;
      setCartError(err?.message || 'Could not remove item.');
    } finally {
      setCartBusyDishId(null);
    }
  };

  const handleCancelOrder = async (orderId) => {
    if (cancellingOrder) return;
    setOrderCancelError('');
    setCancellingOrder(true);
    try {
      const updated = await apiCancelOrderViaMcp(token, orderId, {
        onSlow: setWaking,
        onUnauthorized: handleUnauthorized,
      });
      setActiveOrder(updated);
    } catch (err) {
      if (err?.status === 401) return;
      setOrderCancelError(err?.message || 'Could not cancel this order.');
      await refreshCartAndOrders();
    } finally {
      setCancellingOrder(false);
    }
  };

  const handleMicToggle = () => {
    setVoiceError('');
    if (listening) {
      try {
        recognitionRef.current?.stop?.();
      } catch {
        // Ignore stop errors.
      }
      setListening(false);
      return;
    }

    const RecognitionCtor = getSpeechRecognitionCtor();
    if (!RecognitionCtor) return;

    // Stop speech output immediately when the mic starts.
    stopSpeaking();

    try {
      const recognition = new RecognitionCtor();
      // en-IN keeps Hinglish output in Latin script so code guards can parse it.
      recognition.lang = 'en-IN';
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      recognitionRef.current = recognition;

      recognition.onstart = () => setListening(true);
      recognition.onresult = (event) => {
        const transcript = event?.results?.[0]?.[0]?.transcript || '';
        if (transcript.trim()) {
          // Put recognised text in the input box for user review — NEVER auto-send.
          setInput((prev) => (prev.trim() ? `${prev.trim()} ${transcript.trim()}` : transcript.trim()));
        }
      };
      recognition.onerror = () => {
        setListening(false);
        setVoiceError('Could not capture voice input. Please try again or type your message.');
      };
      recognition.onend = () => {
        setListening(false);
      };
      recognition.start();
    } catch {
      setListening(false);
      setVoiceError('Voice input could not start. Check microphone permission.');
    }
  };

  const cartItemCount = (cart?.items || []).reduce((acc, item) => acc + (item.quantity || 0), 0);

  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800/90 bg-slate-950/95 backdrop-blur">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-2 px-3 py-3 sm:px-6">
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold uppercase tracking-[0.2em] text-amber-400">
              Twiggy Genie
            </p>
          </div>

          <nav className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileCartOpen(true)}
              className="min-h-10 rounded-xl border border-slate-700 bg-slate-900 px-3 text-xs font-semibold text-slate-100 transition hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 md:hidden"
            >
              Cart ({cartItemCount})
            </button>
            <Link
              to="/profile"
              className="inline-flex min-h-10 items-center rounded-xl border border-slate-700 bg-slate-900 px-3 text-xs font-medium text-slate-200 transition hover:border-slate-500 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              Profile
            </Link>
            <button
              type="button"
              onClick={logout}
              className="min-h-10 rounded-xl border border-slate-700 bg-slate-900 px-3 text-xs font-medium text-slate-200 transition hover:border-slate-500 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              Log out
            </button>
          </nav>
        </div>
      </header>

      <div className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 gap-4 px-3 py-4 sm:px-6 md:grid-cols-[minmax(0,1fr)_320px]">
        <main className="flex min-w-0 flex-col gap-4">
          <ServerWakeBanner visible={waking} />

          {chatResetNotice && (
            <div
              role="status"
              className="rounded-xl border border-sky-500/40 bg-sky-950/40 px-4 py-3 text-sm text-sky-100"
            >
              Your previous chat session was reset. Your cart is still saved, and any earlier approvals were cleared.
            </div>
          )}

          {closedNotice && (
            <div
              role="status"
              className="rounded-xl border border-amber-500/40 bg-amber-950/40 px-4 py-3 text-sm text-amber-100"
            >
              {closedNotice}
            </div>
          )}

          {bannerError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-sm text-rose-100"
            >
              {bannerError.text}
            </div>
          )}

          {activeOrder && (
            <OrderCard
              order={activeOrder}
              cancelling={cancellingOrder}
              cancelError={orderCancelError}
              onCancelOrder={handleCancelOrder}
            />
          )}

          <section
            aria-label="Conversation with Genie"
            className="flex min-h-[280px] flex-1 flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
          >
            {messages.length === 0 ? (
              <div className="my-auto py-8 text-center">
                <h1 className="text-lg font-bold text-white sm:text-xl">
                  What are you craving today?
                </h1>
                <p className="mt-2 text-sm text-slate-400">
                  Ask Genie for dishes in your city, diet, and budget. Every order requires your explicit confirmation.
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => sendTurn('my usual')}
                    className="min-h-10 rounded-full border border-amber-500/50 bg-amber-500/10 px-4 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    Your usual
                  </button>
                </div>
                <p className="mt-4 text-xs text-slate-500">
                  Suggestions for {timeSuggestions.period}
                </p>
                <div className="mt-2 flex flex-wrap justify-center gap-2">
                  {timeSuggestions.chips.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      disabled={sending}
                      onClick={() => sendTurn(prompt)}
                      className="min-h-10 rounded-full border border-slate-700 bg-slate-900/90 px-3.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-amber-400/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => (
                <article
                  key={msg.id}
                  className={`max-w-full min-w-0 rounded-2xl px-4 py-3 text-sm ${
                    msg.role === 'user'
                      ? 'ml-auto max-w-[88%] bg-amber-500 text-slate-950'
                      : 'mr-auto max-w-[92%] border border-slate-800 bg-slate-950/80 text-slate-100'
                  }`}
                >
                  <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                  {msg.role === 'assistant' && <ToolTrace steps={msg.steps} />}
                </article>
              ))
            )}

            {waitingNote && (
              <div
                role="status"
                className="rounded-xl border border-amber-500/30 bg-amber-950/30 px-3 py-2 text-xs text-amber-200"
              >
                {waitingNote}
              </div>
            )}

            {sending && (
              <p role="status" className="text-xs text-slate-400">
                Genie is working…
              </p>
            )}

            {pendingPreview && (
              <PreviewCard
                preview={pendingPreview}
                disabled={sending}
                onConfirm={handleConfirmPreview}
                onCancel={handleCancelPreview}
              />
            )}

            <div ref={messagesEndRef} />
          </section>

          {voiceError && (
            <div
              role="status"
              className="rounded-xl border border-amber-500/40 bg-amber-950/40 px-4 py-2 text-xs text-amber-100"
            >
              {voiceError}
            </div>
          )}

          <form onSubmit={handleFormSubmit} className="sticky bottom-0 flex gap-2 bg-slate-950/95 pb-2 pt-1">
            <label htmlFor="chat-input" className="sr-only">
              Message Genie
            </label>
            {voiceRecSupported && (
              <button
                type="button"
                disabled={sending}
                onClick={handleMicToggle}
                aria-label={listening ? 'Stop voice input' : 'Start voice input'}
                aria-pressed={listening}
                className={`min-h-11 shrink-0 rounded-xl border px-3 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60 ${
                  listening
                    ? 'border-rose-400 bg-rose-500/20 text-rose-100'
                    : 'border-slate-700 bg-slate-900 text-slate-200 hover:border-slate-500'
                }`}
              >
                {listening ? 'Stop' : 'Mic'}
              </button>
            )}
            {voiceSynthSupported && (
              <button
                type="button"
                onClick={() => setMuted((prev) => !prev)}
                aria-label={muted ? 'Unmute replies' : 'Mute replies'}
                aria-pressed={muted}
                className="min-h-11 shrink-0 rounded-xl border border-slate-700 bg-slate-900 px-3 text-xs font-semibold text-slate-200 transition hover:border-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
              >
                {muted ? 'Unmute' : 'Mute'}
              </button>
            )}
            <input
              id="chat-input"
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask for spicy veg dishes under Rs 300…"
              disabled={sending}
              className="min-h-11 min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-base text-slate-100 placeholder-slate-500 transition focus-visible:border-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="min-h-11 shrink-0 rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Send
            </button>
          </form>
        </main>

        <aside className="hidden overflow-hidden rounded-2xl border border-slate-800 md:sticky md:top-20 md:block md:h-[calc(100vh-6.5rem)]">
          <CartPanel
            cart={cart}
            busyDishId={cartBusyDishId}
            cartError={cartError}
            onUpdateQuantity={handleUpdateCartQty}
            onRemoveItem={handleRemoveCartItem}
          />
        </aside>
      </div>

      {mobileCartOpen && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/70 md:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Shopping cart drawer"
        >
          <div className="h-full w-full max-w-xs border-l border-slate-800 bg-slate-900">
            <CartPanel
              cart={cart}
              busyDishId={cartBusyDishId}
              cartError={cartError}
              onUpdateQuantity={handleUpdateCartQty}
              onRemoveItem={handleRemoveCartItem}
              onCloseMobile={() => setMobileCartOpen(false)}
              isMobileDrawer
            />
          </div>
        </div>
      )}
    </div>
  );
}
