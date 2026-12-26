const CLEAR_YES_PHRASES = new Set([
  'yes',
  'y',
  'yeah',
  'yep',
  'yup',
  'confirm',
  'confirmed',
  'go ahead',
  'place it',
  'place the order',
  'order it',
  'confirm order',
  'confirm it',
  'proceed',
  'haan',
  'ha',
  'han',
  'haan ji',
  'haanji',
  'haan kar do',
  'ha kar do',
  'haanji kar do',
  'haan order kar do',
  'haan bhej do',
  'kar do',
  'bhej do',
  'yes please',
  'sure go ahead',
  'ok place it',
  'okay place it',
]);

// Any negation, hesitation, contrast, or quantity change disqualifies a clear yes.
// Allow "do" only as the Hindi verb ending in "kar do" / "bhej do", never as quantity "2" (e.g. "do kar do").
const YES_DISQUALIFIER_RE =
  /\b(?:nahi|nahin|mat|ruko|lekin|par|but|however|except|no|not|cancel|wait|change|swap|remove|ek|teen|char|chaar|paanch|\d+)\b|(?<!\bkar\s)(?<!\bbhej\s)\bdo\b/i;

export function parseEtaCap(text) {
  if (typeof text !== 'string') return null;
  const candidates = [];
  const patterns = [
    /(?:under|below|within|in|max(?:imum)?|at\s+most|arrives?\s+in|deliver(?:ed|y)?\s+in|less\s+than)\s*(\d{1,3})\s*(?:min(?:ute)?s?|m)\b/gi,
    /(\d{1,3})\s*(?:min(?:ute)?s?|m)\s*(?:ke\s+andar|se\s+kam|tak|mein|me)\b/gi,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(text)) !== null) {
      const val = Number(match[1]);
      if (Number.isInteger(val) && val > 0) candidates.push(val);
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

/**
 * Parses spice preferences from English and Hinglish (Latin script) text.
 * - "spicy", "teekha", "tikha" set min_spice 3.
 * - "less spicy", "not spicy", "spicy nahi", "spicy mat", "kam teekha",
 *   "teekha nahi", "teekha mat", "mild" MUST NOT trigger min_spice 3 and clear any active min_spice.
 */
export function parseSpicePreference(text) {
  if (typeof text !== 'string') return null;

  const isNegatedOrReduced =
    /\b(?:less\s+spicy|not\s+(?:too\s+|very\s+)?spicy|no\s+spice|mild|low\s+spice|non[-\s]?spicy|less\s+spice|kam\s+teekha|kam\s+tikha|teekha\s+nahi|tikha\s+nahi|teekha\s+mat|tikha\s+mat|spicy\s+nahi|spicy\s+mat|mirchi\s+kam|zyada\s+(?:spicy|teekha|tikha)\s+nahi)\b/i.test(
      text
    );

  if (isNegatedOrReduced) {
    const isMildOrNotSpicy =
      /\b(?:not\s+(?:too\s+|very\s+)?spicy|no\s+spice|mild|low\s+spice|non[-\s]?spicy|teekha\s+nahi|tikha\s+nahi|teekha\s+mat|tikha\s+mat|spicy\s+nahi|spicy\s+mat)\b/i.test(
        text
      );
    return {
      clearMinSpice: true,
      ...(isMildOrNotSpicy ? { maxSpice: 2 } : {}),
    };
  }

  const explicitMin = /(?:spice\s*(?:level)?\s*(?:>=?|at\s+least|min)?\s*([1-5]))/i.exec(text);
  if (explicitMin) {
    return { minSpice: Number(explicitMin[1]), clearMaxSpice: true };
  }

  if (/\b(?:spicy|teekha|tikha)\b/i.test(text)) {
    return { minSpice: 3, clearMaxSpice: true };
  }

  return null;
}

export function stripSpicyFromQuery(query) {
  if (typeof query !== 'string') return query;
  const cleaned = query
    .replace(/\b(?:spicy|teekha|tikha)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function parseClearYes(text) {
  if (typeof text !== 'string') return false;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!,]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!normalized || YES_DISQUALIFIER_RE.test(normalized)) return false;
  return CLEAR_YES_PHRASES.has(normalized);
}

/**
 * Extracts explicit price caps in English and Hinglish (e.g. "under Rs 300",
 * "below 300", "300 ke andar", "300 se kam", "300 tak") while ignoring
 * time/distance phrases ("under 30 minutes", "30 minute ke andar").
 */
export function parsePriceCap(text) {
  if (typeof text !== 'string') return null;
  const candidates = [];

  // Strip explicit minimum-price clauses ("minimum 400", "minimum price 400", "400 se upar", "400 se zyada")
  // so a minimum price can NEVER be misread as a maximum.
  const withoutMin = text
    .replace(/\b(?:minimum(?:\s+price)?|min(?:\s+price)?|at\s+least)\s*(?:rs\.?|inr|₹)?\s*\d{1,6}\b/gi, ' ')
    .replace(/\b(?:rs\.?|inr|₹)?\s*\d{1,6}\s*(?:rs\.?|rupaye|rupees?|inr)?\s*(?:se\s+upar|se\s+zyada|se\s+jyada|or\s+more)\b/gi, ' ');

  const patterns = [
    /(?:under|below|max(?:imum)?|at\s+most|within|up\s*to|less\s+than|budget(?:\s+of)?|<=?)\s*(?:rs\.?|inr|₹)?\s*(\d{2,6})(?!\s*(?:min(?:ute)?s?|hrs?|hours?|km|k|m|sec(?:ond)?s?|people|persons|items?|dishes?|plates?|%))/gi,
    /(?:rs\.?|₹|inr)\s*(\d{2,6})\s*(?:max(?:imum)?|or\s+less|cap|limit)/gi,
    /(?:rs\.?|₹|inr)?\s*(\d{2,6})\s*(?:rs\.?|rupaye|rupees?|inr)?\s*(?:ke\s+andar|se\s+kam|tak)\b/gi,
  ];

  for (const re of patterns) {
    let match;
    while ((match = re.exec(withoutMin)) !== null) {
      const matchedStr = match[0];
      if (/(?:ke\s+andar|se\s+kam|tak)\b/i.test(matchedStr)) {
        const afterNum = withoutMin.slice(match.index + match[0].indexOf(match[1]) + match[1].length);
        if (/^\s*(?:min(?:ute)?s?|hrs?|hours?|km|sec(?:ond)?s?|people|persons|log|logo|logon)\b/i.test(afterNum)) {
          continue;
        }
      }
      const value = Number(match[1]);
      if (Number.isInteger(value) && value > 0) {
        candidates.push(value);
      }
    }
  }

  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

/**
 * Extracts explicit minimum price thresholds (English + Hinglish), e.g.:
 * "minimum 400", "minimum price 400", "min 400", "at least Rs 400", "400 se upar", "400 se zyada".
 */
export function parseMinPrice(text) {
  if (typeof text !== 'string') return null;
  const candidates = [];
  const patterns = [
    /\b(?:minimum(?:\s+price)?|min(?:\s+price)?|at\s+least|above|over|>=?)\s*(?:rs\.?|inr|₹)?\s*(\d{2,6})(?!\s*(?:min(?:ute)?s?|hrs?|hours?|km|k|m|sec(?:ond)?s?|people|persons|items?|dishes?|plates?|%))/gi,
    /(?:rs\.?|inr|₹)?\s*(\d{2,6})\s*(?:rs\.?|rupaye|rupees?|inr)?\s*(?:se\s+upar|se\s+zyada|se\s+jyada|or\s+more|\+)\b/gi,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(text)) !== null) {
      const value = Number(match[1]);
      if (Number.isInteger(value) && value > 0) {
        candidates.push(value);
      }
    }
  }
  if (candidates.length === 0) return null;
  return Math.max(...candidates);
}

export function isMostExpensiveQuery(text) {
  if (typeof text !== 'string') return false;
  return /\b(?:most\s+expensive|highest\s+price|maximum\s+price|max\s+price|sabse\s+mehen?ga|sabse\s+mehnga|mehen?gi?\s+dish|mehen?ga\s+dish|priciest|costliest)\b/i.test(
    text
  );
}

/**
 * True ONLY for follow-up edits/refinements of the current request (e.g. "swap the paneer",
 * "less spicy", "make it two", "10 more suggestions", "aur options").
 * A new standalone question/request returns false so temporary search filters reset.
 */
export function isFollowUpEdit(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  if (!t) return false;
  return /\b(?:swap|replace|remove|delete|make\s+it|change\s+it|update|less\s+spicy|not\s+too\s+spicy|kam\s+teekha|kam\s+tikha|milder|cheaper|sasta|faster|jaldi|more\s+options|more\s+suggestions|aur\s+(?:options|dikhao|batao|chahiye)|same\s+restaurant|same\s+one|instead|is\s+ko|isko|usse|usko|teeno|dono|sab\s+add)\b/i.test(
    t
  );
}

const SHORT_NEUTRAL_REPLY_RE =
  /^(?:yes|y|yeah|yep|yup|no|n|nope|ok|okay|k|sure|confirm|confirmed|cancel|proceed|thanks|thank\s+you|\d{1,2})[.!?\s]*$/i;

// Unambiguous Hinglish markers only — English words like "me", "do", "to", "the", "in" are NEVER included.
const HINGLISH_MARKER_RE =
  /\b(?:mujhe|kuch|bhejo|mangwao|lao|kar\s+do|chahiye|nahi|nahin|mat|ruko|lekin|haan|haanji|teekha|tikha|meetha|meethe|mehenga|mehnga|sabse|jiska|wala|wali|abhi|baje|ke\s+andar|se\s+kam|se\s+upar|se\s+zyada|se\s+jyada|tak|ajaye|aa\s+jaye|teeno|dono|aur|dikhao|batao|mera|meri|mere|bina|moongfali|mungfali|doodh|anda|ande|kaunsa|kaunsi|khule|band|theek|thik)\b/i;

/**
 * Detects language strictly from the current message only (never from earlier turns).
 * Short neutral replies ("yes", "ok", "2") keep `previousLanguage`.
 */
export function detectUserLanguage(text, previousLanguage = 'en') {
  if (typeof text !== 'string') return previousLanguage || 'en';
  const trimmed = text.trim();
  if (!trimmed) return previousLanguage || 'en';
  if (SHORT_NEUTRAL_REPLY_RE.test(trimmed)) {
    return previousLanguage === 'hinglish' ? 'hinglish' : 'en';
  }
  return HINGLISH_MARKER_RE.test(trimmed) ? 'hinglish' : 'en';
}

export function describeActiveFilters(args) {
  const parts = [];
  if (!args || typeof args !== 'object') return parts;
  if (args.query) parts.push(`dish "${args.query}"`);
  if (args.cuisine) parts.push(`cuisine "${args.cuisine}"`);
  if (typeof args.max_eta === 'number') parts.push(`delivery within ${args.max_eta} min`);
  if (typeof args.min_price === 'number') parts.push(`minimum price Rs ${args.min_price}`);
  if (typeof args.max_price === 'number') parts.push(`maximum price Rs ${args.max_price}`);
  if (typeof args.min_spice === 'number') parts.push(`min spice ${args.min_spice}`);
  if (typeof args.max_spice === 'number') parts.push(`max spice ${args.max_spice}`);
  if (typeof args.min_rating === 'number') parts.push(`rating >= ${args.min_rating}`);
  return parts;
}

export function claimsRestaurantsClosed(text) {
  if (typeof text !== 'string') return false;
  return /\b(?:all\s+(?:the\s+)?restaurants?\s+(?:are|appear|seem|look)?\s*closed|restaurants?\s+(?:are\s+)?(?:currently\s+)?closed|everything\s+is\s+closed|nothing\s+is\s+open|no\s+restaurants?\s+(?:are\s+)?open|saare\s+restaurants?\s+band|sab\s+band)\b/i.test(
    text
  );
}

const ALLERGEN_PATTERNS = [
  ['peanut', /\b(?:no\s+peanuts?|peanut[-\s]*free|without\s+peanuts?|allergic\s+to\s+peanuts?|peanut\s+allergy|avoid\s+peanuts?)\b/i],
  ['tree_nut', /\b(?:no\s+(?:tree\s+)?nuts?|nut[-\s]*free|tree[-\s]?nut[-\s]*free|without\s+(?:tree\s+)?nuts?|allergic\s+to\s+(?:tree\s+)?nuts?|nut\s+allergy|avoid\s+(?:tree\s+)?nuts?)\b/i],
  ['dairy', /\b(?:no\s+dairy|dairy[-\s]*free|without\s+dairy|allergic\s+to\s+dairy|dairy\s+allergy|lactose[-\s]*free|no\s+milk)\b/i],
  ['gluten', /\b(?:no\s+gluten|gluten[-\s]*free|without\s+gluten|allergic\s+to\s+gluten|gluten\s+allergy|avoid\s+gluten)\b/i],
  ['soy', /\b(?:no\s+soy(?:a)?|soy[-\s]*free|without\s+soy(?:a)?|allergic\s+to\s+soy(?:a)?|soy\s+allergy|avoid\s+soy(?:a)?)\b/i],
  ['egg', /\b(?:no\s+eggs?|egg[-\s]*free|without\s+eggs?|allergic\s+to\s+eggs?|egg\s+allergy|avoid\s+eggs?)\b/i],
  ['shellfish', /\b(?:no\s+shellfish|shellfish[-\s]*free|without\s+shellfish|allergic\s+to\s+shellfish|shellfish\s+allergy|avoid\s+shellfish)\b/i],
];

const ALLERGEN_KEYWORDS = [
  ['peanut', /\b(?:peanuts?|moongfali|mungfali)\b/i],
  ['tree_nut', /\b(?:tree\s+)?nuts?\b/i],
  ['dairy', /\b(?:dairy|lactose|milk|doodh)\b/i],
  ['gluten', /\bgluten\b/i],
  ['soy', /\bsoy(?:a)?\b/i],
  ['egg', /\b(?:eggs?|and[ae])\b/i],
  ['shellfish', /\bshellfish\b/i],
];

const EXCLUSION_CLAUSE_RE =
  /(?:allergic\s+to|allergy\s+to|avoid|without|no|exclude|can(?:'|no)?t\s+(?:eat|have)|bina)\s+([^.!?;]+)/gi;

const HINGLISH_EXCLUSION_RE =
  /([^.!?;,]+?)\s+(?:mat\s+(?:dalna|daalna|dalo|daalo|dena|karna|chahiye)?|nahi\s+(?:chahiye|dalna|daalna|khana|lena)?|se\s+allergy)/gi;

export function parseStatedAllergens(text) {
  if (typeof text !== 'string') return [];
  const found = new Set();
  for (const [allergen, re] of ALLERGEN_PATTERNS) {
    if (re.test(text)) found.add(allergen);
  }
  // English + "bina ..." prefix clauses (e.g. "allergic to dairy and gluten", "bina peanut ke").
  EXCLUSION_CLAUSE_RE.lastIndex = 0;
  let match;
  while ((match = EXCLUSION_CLAUSE_RE.exec(text)) !== null) {
    const clause = match[1];
    for (const [allergen, re] of ALLERGEN_KEYWORDS) {
      if (re.test(clause)) found.add(allergen);
    }
  }
  // Hinglish postposition clauses (e.g. "peanuts mat dalna", "dairy nahi chahiye", "anda mat").
  HINGLISH_EXCLUSION_RE.lastIndex = 0;
  while ((match = HINGLISH_EXCLUSION_RE.exec(text)) !== null) {
    const clause = match[1];
    for (const [allergen, re] of ALLERGEN_KEYWORDS) {
      if (re.test(clause)) found.add(allergen);
    }
  }
  return [...found];
}

export function parseStatedDiet(text) {
  if (typeof text !== 'string') return null;
  if (/\b(?:i\s+am|i'm|strictly|only|need|want)?\s*jain\b/i.test(text)) {
    return 'jain';
  }
  if (
    /\b(?:non[-\s]?veg\s+(?:nahi|nahin|mat)|meat\s+(?:nahi|mat)|chicken\s+(?:nahi|mat)|shuddh\s+veg|shakahari|pure\s+veg|strictly\s+veg(?:etarian)?|i\s+am\s+vegetarian|i'm\s+vegetarian|i\s+am\s+veg|i'm\s+veg|\bveg\b(?!\s+(?:nahi|nahin|mat)))\b/i.test(
      text
    )
  ) {
    // Only treat standalone "veg" as veg preference when NOT part of "non veg".
    if (/\bnon[-\s]?veg\b/i.test(text) && !/\bnon[-\s]?veg\s+(?:nahi|nahin|mat)\b/i.test(text)) {
      return null;
    }
    return 'veg';
  }
  if (/\b(?:i\s+am\s+eggetarian|i'm\s+eggetarian|strictly\s+eggetarian)\b/i.test(text)) {
    return 'eggetarian';
  }
  return null;
}

const WORD_NUMBERS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

/**
 * Extracts requested serving/people count (e.g. "for two", "for 4 people").
 * Returns null if no count is explicitly stated.
 */
export function parseRequestedPeopleCount(text) {
  if (typeof text !== 'string') return null;
  const numMatch = /\bfor\s+(\d{1,2})(?:\s+(?:people|persons?|guests?|of\s+us))?\b/i.exec(text);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 50) return n;
  }
  const wordMatch = /\bfor\s+(one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:people|persons?|guests?|of\s+us))?\b/i.exec(text);
  if (wordMatch) {
    return WORD_NUMBERS[wordMatch[1].toLowerCase()] ?? null;
  }
  return null;
}

/**
 * Conservative check: returns true ONLY for clear food-ordering requests.
 * Returns false for vague requests, plain cart edits, questions, cancel/track,
 * or anything ambiguous ("if unsure, do not run it").
 */
export function isClearOrderFoodRequest(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.endsWith('?')) return false;

  if (
    /\b(?:add\b.+\bto\s+(?:my\s+)?cart|put\b.+\bin\s+(?:my\s+)?cart|just\s+add|only\s+add|make\s+it|swap|remove|delete|replace|update|change|increase|decrease|cancel|track|status|where\s+is\s+my\s+order|something\s+nice|anything\s+nice|surprise\s+me|what(?:'s|\s+is)\s+good|show\s+me|list|menu)\b/i.test(
      trimmed
    )
  ) {
    return false;
  }

  if (/^(?:what|which|who|where|when|why|how|can\s+you\s+show|do\s+you\s+have|find|search|recommend|suggest)\b/i.test(trimmed)) {
    return false;
  }

  const hasOrderVerb = /\b(?:order|get\s+me|i\s+want|i'd\s+like|i\s+would\s+like|buy\s+me|bhejo|mangwao|mangwa\s+do|lao)\b/i.test(trimmed);
  const hasForCount = parseRequestedPeopleCount(trimmed) !== null;
  if (!hasOrderVerb && !hasForCount) return false;

  if (/^(?:order|get\s+me|i\s+want)\s+(?:something|anything|food)\.?$/i.test(trimmed)) {
    return false;
  }

  return true;
}

const DISH_ALLERGEN_HINTS = [
  ['egg', /\begg(?:s)?\b/i],
  ['shellfish', /\b(?:prawn|prawns|shrimp|crab|lobster|shellfish)\b/i],
  ['peanut', /\bpeanuts?\b/i],
  ['tree_nut', /\b(?:tree\s+nuts?|almond|cashew|pistachio|walnut)s?\b/i],
  ['dairy', /\b(?:paneer|cheese|butter|milk|dairy|ghee|cream|malai|curd|lassi|rabri|rasmalai)\b/i],
  ['gluten', /\b(?:gluten|naan|roti|paratha|noodles|wheat|bread|kulcha|bhatura)\b/i],
  ['soy', /\b(?:soy|soya|tofu)\b/i],
];

const MEAT_HINT_RE = /\b(?:chicken|mutton|fish|prawn|prawns|shrimp|lamb|beef|pork|crab|lobster|shellfish)\b/i;
const EGG_HINT_RE = /\begg(?:s)?\b/i;

function indefiniteArticle(word) {
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}

/**
 * Returns a code-confirmed allergen or diet conflict between the user's request text
 * and their profile/conversation restrictions, or null if none is confirmed.
 * Never guesses when the miss is due to price, hours, or city.
 */
export function detectConfirmedConflictForMessage(text, userProfile, extraAllergens, extraDiet) {
  if (typeof text !== 'string' || !text.trim()) return null;

  // Strip explicit negation clauses like "no peanuts" / "allergic to egg" / "without dairy"
  // so stating an allergy is never misread as requesting that allergen.
  const positiveText = text.replace(
    /\b(?:no|without|avoid|allergic\s+to|allergy\s+to|free\s+of)\s+[a-z\s,]+(?=[.!?;]|$)/gi,
    ' '
  );

  const profileAllergens = new Set((userProfile?.allergens ?? []).map((a) => String(a).toLowerCase()));
  const chatAllergens = new Set([...(extraAllergens ?? [])].map((a) => String(a).toLowerCase()));

  for (const [allergen, re] of DISH_ALLERGEN_HINTS) {
    if (!re.test(positiveText)) continue;
    if (profileAllergens.has(allergen)) {
      return { kind: 'allergen', value: allergen, source: 'profile' };
    }
    if (chatAllergens.has(allergen)) {
      return { kind: 'allergen', value: allergen, source: 'chat' };
    }
  }

  const profileDiet = userProfile?.diet ? String(userProfile.diet).toLowerCase() : null;
  const chatDiet = extraDiet ? String(extraDiet).toLowerCase() : null;
  const requestsMeat = MEAT_HINT_RE.test(positiveText);
  const requestsEgg = EGG_HINT_RE.test(positiveText);

  if (requestsMeat && (profileDiet === 'veg' || profileDiet === 'jain' || profileDiet === 'eggetarian')) {
    return { kind: 'diet', value: profileDiet, source: 'profile' };
  }
  if (requestsEgg && (profileDiet === 'veg' || profileDiet === 'jain')) {
    return { kind: 'diet', value: profileDiet, source: 'profile' };
  }
  if (requestsMeat && (chatDiet === 'veg' || chatDiet === 'jain' || chatDiet === 'eggetarian')) {
    return { kind: 'diet', value: chatDiet, source: 'chat' };
  }
  if (requestsEgg && (chatDiet === 'veg' || chatDiet === 'jain')) {
    return { kind: 'diet', value: chatDiet, source: 'chat' };
  }

  return null;
}

export function formatConfirmedConflictMessage(conflict, lang = 'en') {
  if (!conflict) return null;
  const label = conflict.value.replace(/_/g, ' ');
  if (lang === 'hinglish') {
    if (conflict.kind === 'allergen') {
      return conflict.source === 'profile'
        ? `Main ye offer nahi kar sakta kyunki aapke profile mein ${label} allergy hai.`
        : `Main ye offer nahi kar sakta kyunki aapne is chat mein ${label} se bachne ko kaha hai.`;
    }
    return conflict.source === 'profile'
      ? `Main ye offer nahi kar sakta kyunki aapka profile diet ${label} hai.`
      : `Main ye offer nahi kar sakta kyunki aapne is chat mein ${label} diet manga hai.`;
  }
  if (conflict.kind === 'allergen') {
    if (conflict.source === 'profile') {
      return `I can't offer that because your profile lists ${indefiniteArticle(label)} ${label} allergy.`;
    }
    return `I can't offer that because you asked to avoid ${label} in this chat.`;
  }
  if (conflict.source === 'profile') {
    return `I can't offer that because your profile diet is ${label}.`;
  }
  return `I can't offer that because you asked for a ${label} diet in this chat.`;
}

export function stripDescriptionRecursive(value) {
  if (Array.isArray(value)) {
    return value.map(stripDescriptionRecursive);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'description') continue;
    out[k] = stripDescriptionRecursive(v);
  }
  return out;
}

export function extractSeenDishesFromToolResult(toolName, result) {
  const dishes = [];
  if (!result || typeof result !== 'object') return dishes;

  if (toolName === 'search_restaurants' && Array.isArray(result.restaurants)) {
    for (const r of result.restaurants) {
      if (Array.isArray(r.dishes)) {
        for (const d of r.dishes) {
          if (d?.id) {
            dishes.push({
              dish_id: d.id,
              name: d.name,
              veg_type: d.veg_type,
              jain_friendly: d.jain_friendly ?? undefined,
              allergens: d.allergens ?? [],
            });
          }
        }
      }
    }
  } else if (toolName === 'get_menu' && Array.isArray(result.dishes)) {
    for (const d of result.dishes) {
      if (d?.id) {
        dishes.push({
          dish_id: d.id,
          name: d.name,
          veg_type: d.veg_type,
          jain_friendly: d.jain_friendly,
          allergens: d.allergens ?? [],
        });
      }
    }
  } else if (
    (toolName === 'view_cart' ||
      toolName === 'add_to_cart' ||
      toolName === 'update_cart_item' ||
      toolName === 'remove_from_cart') &&
    Array.isArray(result.items)
  ) {
    for (const item of result.items) {
      if (item?.dish_id) {
        dishes.push({
          dish_id: item.dish_id,
          name: item.name,
          veg_type: item.veg_type,
          jain_friendly: item.jain_friendly,
          allergens: item.allergens ?? [],
        });
      }
    }
  }
  return dishes;
}

export function compactToolResult(toolName, rawResult) {
  const clean = stripDescriptionRecursive(rawResult);
  if (!clean || typeof clean !== 'object') return clean;

  if (toolName === 'search_restaurants' && Array.isArray(clean.restaurants)) {
    return {
      open_restaurants: clean.total_restaurants,
      open_dishes: clean.total_dishes,
      ...(clean.named_restaurant_status
        ? { named: clean.named_restaurant_status }
        : {}),
      ...(clean.closed_matches
        ? {
            closed_matches: clean.closed_matches,
            ...(clean.total_restaurants === 0 && clean.closed_matches.dishes > 0
              ? {
                  note: `All matching restaurants are closed by opening hours; next open at ${clean.closed_matches.next_open_at}. Do not search again.`,
                }
              : {}),
          }
        : {}),
      restaurants: clean.restaurants.slice(0, 5).map((r) => ({
        id: r.id,
        name: r.name,
        cuisine: r.cuisine,
        rating: r.rating,
        eta: r.eta_minutes,
        dishes: (r.dishes ?? []).slice(0, 3).map((d) => ({
          id: d.id,
          name: d.name,
          price: d.price,
          veg: d.veg_type,
          spice: d.spice_level,
          eta: d.eta_minutes,
          ...(Array.isArray(d.allergens) && d.allergens.length > 0 ? { allergens: d.allergens } : {}),
        })),
      })),
    };
  }

  if (toolName === 'get_menu' && Array.isArray(clean.dishes)) {
    const allowed = clean.dishes.filter((d) => d.allowed);
    const blocked = clean.dishes.filter((d) => !d.allowed);
    return {
      restaurant: {
        id: clean.restaurant?.id,
        name: clean.restaurant?.name,
        open: clean.restaurant?.is_open,
        hours: clean.restaurant?.open_hours,
      },
      allowed_count: allowed.length,
      blocked_count: blocked.length,
      dishes: allowed.slice(0, 10).map((d) => ({
        id: d.id,
        name: d.name,
        price: d.price,
        veg: d.veg_type,
        spice: d.spice_level,
        eta: d.eta_minutes,
        ...(d.jain_friendly ? { jain: true } : {}),
        ...(Array.isArray(d.allergens) && d.allergens.length > 0 ? { allergens: d.allergens } : {}),
      })),
    };
  }

  return clean;
}

export function summarizeToolResult(toolName, result) {
  if (!result || typeof result !== 'object') return 'done';
  if (result.error || result.code) {
    return `error: ${result.code ?? 'FAILED'} - ${result.message ?? result.error}`;
  }
  switch (toolName) {
    case 'search_restaurants':
      if (result.named_restaurant_status && result.named_restaurant_status.match_type !== 'exact') {
        return `named match: ${result.named_restaurant_status.match_type} (${result.named_restaurant_status.matches?.length ?? 0} candidates)`;
      }
      if ((result.total_restaurants ?? 0) === 0 && result.closed_matches?.dishes > 0) {
        return `0 open; ${result.closed_matches.dishes} dishes in ${result.closed_matches.restaurants} closed restaurants (next open ${result.closed_matches.next_open_at ?? 'unknown'})`;
      }
      return `${result.total_restaurants ?? 0} restaurants, ${result.total_dishes ?? 0} matching dishes`;
    case 'get_menu':
      return `${result.restaurant?.name ?? 'restaurant'}: ${result.allowed_count ?? 0}/${result.total_dishes ?? 0} allowed`;
    case 'view_cart':
    case 'add_to_cart':
    case 'update_cart_item':
    case 'remove_from_cart':
      return `${result.items?.length ?? 0} item(s), total Rs ${result.total ?? 0}`;
    case 'preview_order':
      return `${result.status}, total Rs ${result.total ?? 0}`;
    case 'place_order':
    case 'track_order':
    case 'cancel_order':
      return `order ${result.status}, total Rs ${result.total ?? 0}`;
    default:
      return 'done';
  }
}
