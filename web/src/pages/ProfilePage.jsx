import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Layout } from '../components/Layout.jsx';
import { ProfileFields } from '../components/ProfileFields.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { apiGetProfile, apiUpdateProfile } from '../lib/api.js';
import { buildProfilePayload, validateProfileForm } from '../lib/validation.js';

function profileToFormValues(profile) {
  return {
    diet: profile.diet,
    allergens: profile.allergens || [],
    budget: profile.budget === null || profile.budget === undefined ? '' : String(profile.budget),
    street: profile.address?.street || '',
    area: profile.address?.area || '',
    city: profile.address?.city || 'Bengaluru',
    pincode: profile.address?.pincode || '',
    lat: profile.address?.lat ?? null,
    lng: profile.address?.lng ?? null,
  };
}

export function ProfilePage() {
  const { token, waking, setWaking, handleUnauthorized, logout } = useAuth();

  const [values, setValues] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFormError('');

    apiGetProfile(token, {
      onSlow: (isSlow) => {
        if (active) setWaking(isSlow);
      },
      onUnauthorized: handleUnauthorized,
    })
      .then((profile) => {
        if (!active) return;
        setValues(profileToFormValues(profile));
      })
      .catch((err) => {
        if (!active || err.status === 401) return;
        setFormError(err.message || 'Unable to load your profile.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token, setWaking, handleUnauthorized]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!values) return;

    setFormError('');
    setSuccessMessage('');

    const errors = validateProfileForm(values);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setSaving(true);
    try {
      const updated = await apiUpdateProfile(token, buildProfilePayload(values), {
        onSlow: setWaking,
        onUnauthorized: handleUnauthorized,
      });
      setValues(profileToFormValues(updated));
      setSuccessMessage('Profile saved.');
    } catch (err) {
      if (err.status === 401) return;
      setFieldErrors(err.fieldErrors || {});
      setFormError(err.message || 'Unable to save your profile.');
    } finally {
      setSaving(false);
    }
  };

  const headerActions = (
    <div className="flex items-center gap-2">
      <Link
        to="/chat"
        className="inline-flex min-h-11 items-center rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm font-medium text-amber-300 transition hover:bg-amber-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
      >
        Chat
      </Link>
      <button
        type="button"
        onClick={logout}
        className="min-h-11 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-medium text-slate-200 transition hover:border-slate-500 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
      >
        Log out
      </button>
    </div>
  );

  return (
    <Layout
      title="Your profile"
      subtitle="Update your dietary preferences, allergens, budget, and delivery address."
      headerRight={headerActions}
      waking={waking}
    >
      {loading ? (
        <p className="text-sm text-slate-400" role="status">
          Loading profile…
        </p>
      ) : (
        <form onSubmit={handleSubmit} noValidate className="space-y-5">
          {formError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-sm text-rose-200"
            >
              {formError}
            </div>
          )}

          {successMessage && (
            <div
              role="status"
              className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-4 py-3 text-sm text-emerald-200"
            >
              {successMessage}
            </div>
          )}

          {values && (
            <>
              <ProfileFields
                values={values}
                errors={fieldErrors}
                onChange={setValues}
                disabled={saving}
                prefix="profile"
              />

              <button
                type="submit"
                disabled={saving}
                className="min-h-11 w-full rounded-xl bg-amber-500 px-4 py-3 text-base font-semibold text-slate-950 transition hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {saving ? 'Saving…' : 'Save profile'}
              </button>
            </>
          )}
        </form>
      )}
    </Layout>
  );
}
