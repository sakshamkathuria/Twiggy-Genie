import { describe, expect, it } from 'vitest';
import { createTextAccumulator, extractVisibleText } from '../src/genie/textAccumulator.js';

describe('Fix 1: visible text accumulation without cut-offs, thoughts, or duplicates', () => {
  it('concatenates multiple visible text parts in order and excludes thought parts', () => {
    const event = {
      content: {
        role: 'model',
        parts: [
          { thought: true, text: 'Internal reasoning should never appear.' },
          { text: 'Added 1 Mysore' },
          { text: ' Masala Dosa from ' },
          { thought: true, text: 'Another hidden thought.' },
          { text: 'Chaat Hub 1 (Total: Rs 343).' },
        ],
      },
    };

    expect(extractVisibleText(event)).toBe(
      'Added 1 Mysore Masala Dosa from Chaat Hub 1 (Total: Rs 343).'
    );
  });

  it('handles partial streaming followed by final aggregated event with nothing lost or repeated', () => {
    const acc = createTextAccumulator();
    const emitted = [];

    const push = (ev) => {
      const res = acc.consume(ev);
      if (res) emitted.push(res.delta);
    };

    push({
      partial: true,
      content: { parts: [{ thought: true, text: 'secret plan' }, { text: 'Hello ' }] },
    });
    push({
      partial: true,
      content: { parts: [{ text: 'from Genie' }] },
    });
    // Final aggregated event repeats already-streamed prefix and adds final punctuation.
    push({
      partial: false,
      content: { parts: [{ thought: true, text: 'secret plan' }, { text: 'Hello from Genie!' }] },
    });

    expect(emitted.join('')).toBe('Hello from Genie!');
    expect(acc.getFullText()).toBe('Hello from Genie!');
  });

  it('emits nothing extra when final event equals exact streamed partials', () => {
    const acc = createTextAccumulator();
    const emitted = [];

    for (const ev of [
      { partial: true, content: { parts: [{ text: 'One ' }] } },
      { partial: true, content: { parts: [{ text: 'two.' }] } },
      { partial: false, content: { parts: [{ text: 'One two.' }] } },
    ]) {
      const res = acc.consume(ev);
      if (res) emitted.push(res.delta);
    }

    expect(emitted).toEqual(['One ', 'two.']);
    expect(acc.getFullText()).toBe('One two.');
  });
});
