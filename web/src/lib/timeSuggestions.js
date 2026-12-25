const istHourFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  hour12: false,
});

export function getIstHour(date = new Date()) {
  const raw = Number(istHourFormatter.format(date));
  if (!Number.isFinite(raw)) return 12;
  return raw === 24 ? 0 : raw;
}

export function getTimeSuggestions(date = new Date()) {
  const hour = getIstHour(date);

  if (hour >= 6 && hour < 11) {
    return {
      period: 'Morning (IST)',
      chips: [
        'Light breakfast under Rs 250',
        'South Indian dosa under Rs 300',
        'Quick breakfast in 30 minutes',
      ],
    };
  }
  if (hour >= 11 && hour < 16) {
    return {
      period: 'Lunch (IST)',
      chips: [
        'Quick lunch under Rs 300',
        'Spicy veg lunch under Rs 350',
        'Light jain lunch',
      ],
    };
  }
  if (hour >= 16 && hour < 19) {
    return {
      period: 'Evening snacks (IST)',
      chips: [
        'Evening snacks under Rs 200',
        'Street food under Rs 250',
        'Something spicy under Rs 250',
      ],
    };
  }
  if (hour >= 19 && hour < 23) {
    return {
      period: 'Dinner (IST)',
      chips: [
        'Dinner under Rs 400',
        'Spicy veg dinner under Rs 300',
        'Biryani for two',
      ],
    };
  }
  return {
    period: 'Late night (IST)',
    chips: [
      'Something spicy under Rs 300',
      'Late night bite under Rs 350',
      'Quick food in 30 minutes',
    ],
  };
}
