/**
 * Extracts all visible text parts from an ADK event in order, excluding thought parts.
 * Preserves whitespace inside/between parts so multi-part replies are never cut off.
 */
export function extractVisibleText(event) {
  const parts = event?.content?.parts;
  if (!Array.isArray(parts)) return '';

  let combined = '';
  for (const part of parts) {
    if (part?.thought === true) continue;
    if (typeof part?.text === 'string' && part.text.length > 0) {
      combined += part.text;
    }
  }
  return combined;
}

/**
 * Tracks streamed partial text and final aggregated text so nothing is lost or repeated.
 */
export function createTextAccumulator() {
  let streamed = '';
  let finalText = '';

  return {
    consume(event) {
      const text = extractVisibleText(event);
      if (!text) return null;

      if (event?.partial === true) {
        streamed += text;
        finalText = streamed;
        return { delta: text, partial: true };
      }

      // Non-partial event (complete turn message or aggregated final chunk).
      if (streamed.length > 0) {
        if (text === streamed) {
          finalText = text;
          streamed = '';
          return null;
        }
        if (text.startsWith(streamed)) {
          const suffix = text.slice(streamed.length);
          finalText = text;
          streamed = '';
          return suffix.length > 0 ? { delta: suffix, partial: false } : null;
        }
        // Final event carried a fresh message distinct from previous partials.
        finalText = text;
        streamed = '';
        return { delta: text, partial: false };
      }

      finalText = text;
      return { delta: text, partial: false };
    },

    getFullText() {
      return finalText;
    },
  };
}
