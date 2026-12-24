import { useState } from 'react';
import { ALLERGENS, CITIES, DIETS } from '../constants.js';
import { FieldError } from './FieldError.jsx';

const inputClass =
  'min-h-11 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-base text-slate-100 placeholder-slate-500 transition focus-visible:border-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60';

export function ProfileFields({ values, errors, onChange, disabled = false, prefix = 'profile' }) {
  const [geoStatus, setGeoStatus] = useState(null);

  const toggleAllergen = (value) => {
    const exists = values.allergens.includes(value);
    const next = exists
      ? values.allergens.filter((item) => item !== value)
      : [...values.allergens, value];
    onChange({ ...values, allergens: next });
  };

  const handleCityChange = (nextCity) => {
    setGeoStatus(null);
    // Always clear saved coordinates when city changes.
    if (nextCity !== values.city) {
      onChange({ ...values, city: nextCity, lat: null, lng: null });
    } else {
      onChange({ ...values, city: nextCity });
    }
  };

  const handleUseLocation = () => {
    setGeoStatus(null);
    if (!navigator.geolocation) {
      setGeoStatus('Location services are not available in this browser.');
      return;
    }
    setGeoStatus('Getting your location…');
    navigator.geolocation.getCurrentPosition(
      (position) => {
        onChange({
          ...values,
          lat: Number(position.coords.latitude.toFixed(6)),
          lng: Number(position.coords.longitude.toFixed(6)),
        });
        setGeoStatus('Location captured.');
      },
      (err) => {
        setGeoStatus(err?.message || 'Unable to get your current location.');
      },
      { enableHighAccuracy: false, timeout: 15_000 }
    );
  };

  const handleClearLocation = () => {
    setGeoStatus('Coordinates cleared.');
    onChange({ ...values, lat: null, lng: null });
  };

  const hasCoords =
    values.lat !== null &&
    values.lat !== undefined &&
    values.lng !== null &&
    values.lng !== undefined;

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor={`${prefix}-diet`} className="mb-1.5 block text-sm font-medium text-slate-200">
            Diet
          </label>
          <select
            id={`${prefix}-diet`}
            value={values.diet}
            onChange={(e) => onChange({ ...values, diet: e.target.value })}
            disabled={disabled}
            aria-invalid={Boolean(errors.diet)}
            aria-describedby={errors.diet ? `${prefix}-diet-error` : undefined}
            className={inputClass}
          >
            {DIETS.map((diet) => (
              <option key={diet.value} value={diet.value}>
                {diet.label}
              </option>
            ))}
          </select>
          <FieldError id={`${prefix}-diet-error`} message={errors.diet} />
        </div>

        <div>
          <label htmlFor={`${prefix}-budget`} className="mb-1.5 block text-sm font-medium text-slate-200">
            Default budget (Rs, optional)
          </label>
          <input
            id={`${prefix}-budget`}
            type="number"
            inputMode="numeric"
            min="1"
            step="1"
            value={values.budget}
            onChange={(e) => onChange({ ...values, budget: e.target.value })}
            disabled={disabled}
            placeholder="No limit"
            aria-invalid={Boolean(errors.budget)}
            aria-describedby={errors.budget ? `${prefix}-budget-error` : undefined}
            className={inputClass}
          />
          <FieldError id={`${prefix}-budget-error`} message={errors.budget} />
        </div>
      </div>

      <fieldset disabled={disabled}>
        <legend className="mb-2 text-sm font-medium text-slate-200">Allergens to avoid</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {ALLERGENS.map((allergen) => {
            const checked = values.allergens.includes(allergen.value);
            return (
              <label
                key={allergen.value}
                className={[
                  'flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-sm transition focus-within:ring-2 focus-within:ring-amber-400',
                  checked
                    ? 'border-amber-500/70 bg-amber-500/15 text-amber-200'
                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-600',
                ].join(' ')}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleAllergen(allergen.value)}
                  className="h-4 w-4 accent-amber-500"
                />
                <span>{allergen.label}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <div className="space-y-4 border-t border-slate-800 pt-5">
        <h2 className="text-base font-semibold text-white">Delivery address</h2>

        <div>
          <label htmlFor={`${prefix}-street`} className="mb-1.5 block text-sm font-medium text-slate-200">
            Street
          </label>
          <input
            id={`${prefix}-street`}
            type="text"
            autoComplete="street-address"
            value={values.street}
            onChange={(e) => onChange({ ...values, street: e.target.value })}
            disabled={disabled}
            aria-invalid={Boolean(errors.street)}
            aria-describedby={errors.street ? `${prefix}-street-error` : undefined}
            className={inputClass}
          />
          <FieldError id={`${prefix}-street-error`} message={errors.street} />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor={`${prefix}-area`} className="mb-1.5 block text-sm font-medium text-slate-200">
              Area
            </label>
            <input
              id={`${prefix}-area`}
              type="text"
              value={values.area}
              onChange={(e) => onChange({ ...values, area: e.target.value })}
              disabled={disabled}
              aria-invalid={Boolean(errors.area)}
              aria-describedby={errors.area ? `${prefix}-area-error` : undefined}
              className={inputClass}
            />
            <FieldError id={`${prefix}-area-error`} message={errors.area} />
          </div>

          <div>
            <label htmlFor={`${prefix}-pincode`} className="mb-1.5 block text-sm font-medium text-slate-200">
              Pincode
            </label>
            <input
              id={`${prefix}-pincode`}
              type="text"
              inputMode="numeric"
              autoComplete="postal-code"
              value={values.pincode}
              onChange={(e) => onChange({ ...values, pincode: e.target.value })}
              disabled={disabled}
              aria-invalid={Boolean(errors.pincode)}
              aria-describedby={errors.pincode ? `${prefix}-pincode-error` : undefined}
              className={inputClass}
            />
            <FieldError id={`${prefix}-pincode-error`} message={errors.pincode} />
          </div>
        </div>

        <div>
          <label htmlFor={`${prefix}-city`} className="mb-1.5 block text-sm font-medium text-slate-200">
            City
          </label>
          <select
            id={`${prefix}-city`}
            value={values.city}
            onChange={(e) => handleCityChange(e.target.value)}
            disabled={disabled}
            aria-invalid={Boolean(errors.city)}
            aria-describedby={errors.city ? `${prefix}-city-error` : undefined}
            className={inputClass}
          >
            {CITIES.map((city) => (
              <option key={city} value={city}>
                {city}
              </option>
            ))}
          </select>
          <FieldError id={`${prefix}-city-error`} message={errors.city} />
          <p className="mt-1 text-xs text-slate-400">
            Changing the city clears saved coordinates.
          </p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
          <p className="text-sm font-medium text-slate-200">Coordinates (optional)</p>
          <p className="mt-1 text-xs text-slate-400">
            {hasCoords
              ? `Saved: ${Number(values.lat).toFixed(5)}, ${Number(values.lng).toFixed(5)}`
              : 'Not set — delivery ETA will use the city centre.'}
          </p>

          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              onClick={handleUseLocation}
              disabled={disabled}
              className="min-h-11 rounded-xl border border-slate-600 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-100 transition hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Use my current location
            </button>
            {hasCoords && (
              <button
                type="button"
                onClick={handleClearLocation}
                disabled={disabled}
                className="min-h-11 rounded-xl border border-slate-700 bg-transparent px-4 py-2 text-sm font-medium text-slate-300 transition hover:border-slate-500 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                Clear location
              </button>
            )}
          </div>

          {geoStatus && (
            <p className="mt-2 text-xs text-slate-300" role="status">
              {geoStatus}
            </p>
          )}
          <FieldError id={`${prefix}-location-error`} message={errors.location} />
        </div>
      </div>
    </div>
  );
}
