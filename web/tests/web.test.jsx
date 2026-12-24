// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App.jsx';
import { AuthProvider } from '../src/context/AuthContext.jsx';
import { clearStoredToken, getStoredToken, setStoredToken } from '../src/lib/storage.js';

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderAt(initialRoute) {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Phase 6 web screens (mocked API)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearStoredToken();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('redirects signed-out user from /profile to /login and wakes server via GET /health', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, { status: 'ok' })
    );

    renderAt('/profile');

    expect(await screen.findByRole('heading', { name: /log in/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/health$/),
      expect.any(Object)
    );
  });

  it('handles login success, wrong password (401), rate limit (429), and no network', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/auth/login')) {
        return jsonResponse(401, { error: 'Invalid email or password' });
      }
      return jsonResponse(404, {});
    });

    renderAt('/login');

    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'alice@example.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'wrongpass' } });
    fireEvent.click(screen.getByRole('button', { name: /log in/i }));

    expect(await screen.findByText(/wrong email or password/i)).toBeInTheDocument();
    // Preserves what user typed
    expect(screen.getByLabelText(/email/i)).toHaveValue('alice@example.com');

    // Rate limited 429
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/api/auth/login')) {
        return jsonResponse(429, { error: 'Too many attempts' });
      }
      return jsonResponse(200, { status: 'ok' });
    });
    fireEvent.click(screen.getByRole('button', { name: /log in/i }));
    expect(await screen.findByText(/too many attempts/i)).toBeInTheDocument();

    // No network
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: /log in/i }));
    expect(await screen.findByText(/unable to reach the server/i)).toBeInTheDocument();

    // Successful login redirects to /profile
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/api/auth/login')) {
        return jsonResponse(200, {
          token: 'tok-login-123',
          expires_at: '2027-01-01T00:00:00.000Z',
          profile: {
            diet: 'veg',
            allergens: [],
            budget: 500,
            address: { street: '1 St', area: 'Indiranagar', city: 'Bengaluru', pincode: '560038', lat: null, lng: null },
          },
        });
      }
      if (String(url).endsWith('/api/profile')) {
        return jsonResponse(200, {
          diet: 'veg',
          allergens: [],
          budget: 500,
          address: { street: '1 St', area: 'Indiranagar', city: 'Bengaluru', pincode: '560038', lat: null, lng: null },
        });
      }
      return jsonResponse(200, { status: 'ok' });
    });

    fireEvent.click(screen.getByRole('button', { name: /log in/i }));
    expect(await screen.findByRole('heading', { name: /your profile/i })).toBeInTheDocument();
    expect(getStoredToken()).toBe('tok-login-123');
  });

  it('handles signup duplicate email (409), 503 unknown outcome without retrying, and success', async () => {
    let signupCalls = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/auth/signup')) {
        signupCalls += 1;
        return jsonResponse(409, { error: 'Email is already registered' });
      }
      return jsonResponse(404, {});
    });

    renderAt('/signup');

    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'dup@example.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'password123' } });
    fireEvent.change(screen.getByLabelText(/street/i), { target: { value: '12 MG Road' } });
    fireEvent.change(screen.getByLabelText(/area/i), { target: { value: 'Ashok Nagar' } });
    fireEvent.change(screen.getByLabelText(/pincode/i), { target: { value: '560001' } });
    fireEvent.click(screen.getByRole('button', { name: /sign up/i }));

    expect(await screen.findByText(/already exists/i)).toBeInTheDocument();
    expect(signupCalls).toBe(1);

    // 503 during signup tells user to try logging in first and does NOT retry
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/api/auth/signup')) {
        signupCalls += 1;
        return jsonResponse(503, { error: 'Unavailable' });
      }
      return jsonResponse(200, { status: 'ok' });
    });
    fireEvent.click(screen.getByRole('button', { name: /sign up/i }));
    expect(await screen.findByText(/try logging in first/i)).toBeInTheDocument();
    expect(signupCalls).toBe(2);

    // Happy signup
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/api/auth/signup')) {
        signupCalls += 1;
        return jsonResponse(201, {
          token: 'tok-signup-1',
          expires_at: '2027-01-01T00:00:00.000Z',
          profile: {
            diet: 'veg',
            allergens: [],
            budget: null,
            address: { street: '12 MG Road', area: 'Ashok Nagar', city: 'Bengaluru', pincode: '560001', lat: null, lng: null },
          },
        });
      }
      if (String(url).endsWith('/api/profile')) {
        return jsonResponse(200, {
          diet: 'veg',
          allergens: [],
          budget: null,
          address: { street: '12 MG Road', area: 'Ashok Nagar', city: 'Bengaluru', pincode: '560001', lat: null, lng: null },
        });
      }
      return jsonResponse(200, { status: 'ok' });
    });

    fireEvent.click(screen.getByRole('button', { name: /sign up/i }));
    expect(await screen.findByRole('heading', { name: /your profile/i })).toBeInTheDocument();
    expect(getStoredToken()).toBe('tok-signup-1');
  });

  it('loads and saves profile, preserves coords on other edits, clears coords on city change, shows location-too-far error', async () => {
    setStoredToken('tok-prof-1');
    let savedPayload = null;
    let shouldFailFar = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/profile') && opts?.method === 'GET') {
        return jsonResponse(200, {
          diet: 'veg',
          allergens: ['peanut'],
          budget: 500,
          address: {
            street: '10 MG Road',
            area: 'Indiranagar',
            city: 'Bengaluru',
            pincode: '560038',
            lat: 12.9716,
            lng: 77.5946,
          },
        });
      }
      if (String(url).endsWith('/api/profile') && opts?.method === 'PUT') {
        if (shouldFailFar) {
          return jsonResponse(400, {
            error: 'Address coordinates are 840.2 km from Mumbai centre (max 50 km)',
          });
        }
        savedPayload = JSON.parse(opts.body);
        return jsonResponse(200, savedPayload);
      }
      return jsonResponse(404, {});
    });

    renderAt('/profile');

    expect(await screen.findByText(/Saved: 12\.97160, 77\.59460/)).toBeInTheDocument();

    // Editing street keeps saved coordinates
    fireEvent.change(screen.getByLabelText(/street/i), { target: { value: '99 Church Street' } });
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));

    expect(await screen.findByText(/profile saved/i)).toBeInTheDocument();
    expect(savedPayload.address.lat).toBe(12.9716);
    expect(savedPayload.address.lng).toBe(77.5946);
    expect(savedPayload.address.street).toBe('99 Church Street');

    // Location too far error
    shouldFailFar = true;
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));
    expect((await screen.findAllByText(/840\.2 km from Mumbai centre/i)).length).toBeGreaterThan(0);

    // Changing city clears coordinates
    fireEvent.change(screen.getByLabelText(/city/i), { target: { value: 'Mumbai' } });
    expect(screen.getByText(/not set/i)).toBeInTheDocument();
  });

  it('clears local session on logout even when API fails, and redirects on 401', async () => {
    setStoredToken('tok-logout-1');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      if (String(url).endsWith('/api/profile') && opts?.method === 'GET') {
        return jsonResponse(200, {
          diet: 'veg',
          allergens: [],
          budget: null,
          address: { street: '1 St', area: 'Area', city: 'Bengaluru', pincode: '560001', lat: null, lng: null },
        });
      }
      if (String(url).endsWith('/api/auth/logout')) {
        return Promise.reject(new TypeError('network down'));
      }
      return jsonResponse(404, {});
    });

    renderAt('/profile');
    expect(await screen.findByRole('heading', { name: /your profile/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /log out/i }));
    expect(await screen.findByRole('heading', { name: /log in/i })).toBeInTheDocument();
    expect(getStoredToken()).toBeNull();
    cleanup();

    // 401 on protected GET /api/profile clears token and goes to /login
    setStoredToken('tok-expired');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/health')) return jsonResponse(200, { status: 'ok' });
      return jsonResponse(401, { error: 'Unauthorized' });
    });
    renderAt('/profile');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /log in/i })).toBeInTheDocument();
    });
    expect(getStoredToken()).toBeNull();
  });

  it('shows waking-up banner after 3 seconds of waiting', async () => {
    vi.useFakeTimers();
    let resolveHealth;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      return new Promise((resolve) => {
        resolveHealth = () => resolve(jsonResponse(200, { status: 'ok' }));
      });
    });

    renderAt('/login');

    expect(screen.queryByText(/waking up/i)).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(screen.getByText(/server is waking up/i)).toBeInTheDocument();

    await act(async () => {
      resolveHealth();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText(/waking up/i)).not.toBeInTheDocument();
  });
});
