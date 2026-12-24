import { CITIES, DIETS } from '../constants.js';

const DIET_VALUES = new Set(DIETS.map((d) => d.value));
const CITY_VALUES = new Set(CITIES);

export function validateLoginForm({ email, password }) {
  const errors = {};
  if (!email.trim()) {
    errors.email = 'Email is required.';
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    errors.email = 'Enter a valid email address.';
  }
  if (!password) {
    errors.password = 'Password is required.';
  }
  return errors;
}

export function validateProfileForm(values) {
  const errors = {};

  if (!DIET_VALUES.has(values.diet)) {
    errors.diet = 'Select a diet preference.';
  }

  if (values.budget !== '' && values.budget !== null && values.budget !== undefined) {
    const parsed = Number(values.budget);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      errors.budget = 'Budget must be a whole number above 0, or left empty.';
    }
  }

  if (!values.street.trim()) {
    errors.street = 'Street address is required.';
  }
  if (!values.area.trim()) {
    errors.area = 'Area is required.';
  }
  if (!CITY_VALUES.has(values.city)) {
    errors.city = 'Select one of the 6 supported cities.';
  }
  if (!values.pincode.trim()) {
    errors.pincode = 'Pincode is required.';
  }

  const hasLat = values.lat !== null && values.lat !== undefined && values.lat !== '';
  const hasLng = values.lng !== null && values.lng !== undefined && values.lng !== '';
  if (hasLat !== hasLng) {
    errors.location = 'Both latitude and longitude are required, or clear location.';
  }

  return errors;
}

export function validateSignupForm(values) {
  const errors = validateProfileForm(values);
  if (!values.email.trim()) {
    errors.email = 'Email is required.';
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email.trim())) {
    errors.email = 'Enter a valid email address.';
  }
  if (!values.password) {
    errors.password = 'Password is required.';
  } else if (values.password.length < 8) {
    errors.password = 'Password must be at least 8 characters.';
  }
  return errors;
}

export function buildProfilePayload(values) {
  const trimmedBudget =
    values.budget === null || values.budget === undefined ? '' : String(values.budget).trim();
  const hasCoords =
    values.lat !== null &&
    values.lat !== undefined &&
    values.lat !== '' &&
    values.lng !== null &&
    values.lng !== undefined &&
    values.lng !== '';

  return {
    diet: values.diet,
    allergens: values.allergens,
    budget: trimmedBudget === '' ? null : Number(trimmedBudget),
    address: {
      street: values.street.trim(),
      area: values.area.trim(),
      city: values.city,
      pincode: values.pincode.trim(),
      ...(hasCoords ? { lat: Number(values.lat), lng: Number(values.lng) } : { lat: null, lng: null }),
    },
  };
}
