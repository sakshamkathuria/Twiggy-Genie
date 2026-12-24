import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FieldError } from '../components/FieldError.jsx';
import { Layout } from '../components/Layout.jsx';
import { ProfileFields } from '../components/ProfileFields.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { apiSignup } from '../lib/api.js';
import { buildProfilePayload, validateSignupForm } from '../lib/validation.js';

const inputClass =
  'min-h-11 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-base text-slate-100 placeholder-slate-500 transition focus-visible:border-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60';

export function SignupPage() {
  const { signInWithToken, waking, setWaking } = useAuth();
  const navigate = useNavigate();

  const [values, setValues] = useState({
    email: '',
    password: '',
    diet: 'veg',
    allergens: [],
    budget: '',
    street: '',
    area: '',
    city: 'Bengaluru',
    pincode: '',
    lat: null,
    lng: null,
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setFormError('');

    const errors = validateSignupForm(values);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setSubmitting(true);
    try {
      const data = await apiSignup(
        {
          email: values.email.trim(),
          password: values.password,
          profile: buildProfilePayload(values),
        },
        { onSlow: setWaking }
      );
      signInWithToken(data.token);
      navigate('/profile', { replace: true });
    } catch (err) {
      setFieldErrors(err.fieldErrors || {});
      setFormError(err.message || 'Unable to create account.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Layout
      title="Create account"
      subtitle="Set your diet, allergen preferences, and delivery address."
      waking={waking}
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-5">
        {formError && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-sm text-rose-200"
          >
            {formError}
          </div>
        )}

        <div>
          <label htmlFor="signup-email" className="mb-1.5 block text-sm font-medium text-slate-200">
            Email
          </label>
          <input
            id="signup-email"
            type="email"
            autoComplete="email"
            value={values.email}
            onChange={(e) => setValues({ ...values, email: e.target.value })}
            disabled={submitting}
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'signup-email-error' : undefined}
            className={inputClass}
          />
          <FieldError id="signup-email-error" message={fieldErrors.email} />
        </div>

        <div>
          <label htmlFor="signup-password" className="mb-1.5 block text-sm font-medium text-slate-200">
            Password (at least 8 characters)
          </label>
          <input
            id="signup-password"
            type="password"
            autoComplete="new-password"
            value={values.password}
            onChange={(e) => setValues({ ...values, password: e.target.value })}
            disabled={submitting}
            aria-invalid={Boolean(fieldErrors.password)}
            aria-describedby={fieldErrors.password ? 'signup-password-error' : undefined}
            className={inputClass}
          />
          <FieldError id="signup-password-error" message={fieldErrors.password} />
        </div>

        <div className="border-t border-slate-800 pt-5">
          <ProfileFields
            values={values}
            errors={fieldErrors}
            onChange={setValues}
            disabled={submitting}
            prefix="signup"
          />
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="min-h-11 w-full rounded-xl bg-amber-500 px-4 py-3 text-base font-semibold text-slate-950 transition hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {submitting ? 'Creating account…' : 'Sign up'}
        </button>

        <p className="text-center text-sm text-slate-400">
          Already have an account?{' '}
          <Link
            to="/login"
            className="font-medium text-amber-400 underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            Log in
          </Link>
        </p>
      </form>
    </Layout>
  );
}
