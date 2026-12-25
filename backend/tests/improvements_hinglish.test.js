import { describe, expect, it } from 'vitest';
import {
  isClearOrderFoodRequest,
  parseClearYes,
  parseEtaCap,
  parsePriceCap,
  parseSpicePreference,
  parseStatedAllergens,
  parseStatedDiet,
  stripSpicyFromQuery,
} from '../src/genie/guards.js';

describe('Task 2: Hinglish code guards (Latin script, negations, and safety)', () => {
  it('parses Hinglish price caps and ignores time durations like "30 minute ke andar"', () => {
    expect(parsePriceCap('kuch spicy veg bhejo 300 ke andar, peanuts mat dalna')).toBe(300);
    expect(parsePriceCap('paneer 250 se kam')).toBe(250);
    expect(parsePriceCap('biryani 400 tak')).toBe(400);
    expect(parsePriceCap('30 minute ke andar bhejo')).toBeNull();
    expect(parsePriceCap('30 min tak aa jaye')).toBeNull();
    expect(parseEtaCap('30 minute ke andar bhejo')).toBe(30);
    expect(parseEtaCap('25 min tak deliver karo')).toBe(25);
  });

  it('parses Hinglish yes strictly and rejects negations, qualifiers, and quantity edits', () => {
    expect(parseClearYes('haan')).toBe(true);
    expect(parseClearYes('haan ji')).toBe(true);
    expect(parseClearYes('haan kar do')).toBe(true);
    expect(parseClearYes('haan bhej do')).toBe(true);

    expect(parseClearYes('haan lekin do kar do')).toBe(false);
    expect(parseClearYes('nahi')).toBe(false);
    expect(parseClearYes('nahin kar do')).toBe(false);
    expect(parseClearYes('mat karo')).toBe(false);
    expect(parseClearYes('ruko')).toBe(false);
    expect(parseClearYes('haan par spicy nahi')).toBe(false);
    expect(parseClearYes('haan 2 kar do')).toBe(false);
    expect(parseClearYes('ok cancel')).toBe(false);
    expect(parseClearYes('maybe')).toBe(false);
  });

  it('handles Hinglish spice negations without setting min_spice 3', () => {
    expect(parseSpicePreference('kuch spicy veg bhejo 300 ke andar')).toEqual({
      minSpice: 3,
      clearMaxSpice: true,
    });
    expect(parseSpicePreference('kuch teekha lao')).toEqual({
      minSpice: 3,
      clearMaxSpice: true,
    });
    expect(stripSpicyFromQuery('teekha paneer')).toBe('paneer');

    const neg1 = parseSpicePreference('spicy nahi chahiye');
    expect(neg1.minSpice).toBeUndefined();
    expect(neg1.clearMinSpice).toBe(true);

    const neg2 = parseSpicePreference('kam teekha banana');
    expect(neg2.minSpice).toBeUndefined();
    expect(neg2.clearMinSpice).toBe(true);

    const neg3 = parseSpicePreference('teekha mat dalna');
    expect(neg3.minSpice).toBeUndefined();
    expect(neg3.clearMinSpice).toBe(true);
  });

  it('parses Hinglish allergies and diet negations without loosening diet', () => {
    expect(parseStatedAllergens('kuch spicy veg bhejo 300 ke andar, peanuts mat dalna')).toContain('peanut');
    expect(parseStatedAllergens('moongfali mat dalna')).toContain('peanut');
    expect(parseStatedAllergens('bina dairy ke kuch bhejo')).toContain('dairy');
    expect(parseStatedAllergens('anda mat dalna, gluten nahi chahiye')).toEqual(
      expect.arrayContaining(['egg', 'gluten'])
    );

    expect(parseStatedDiet('non veg nahi')).toBe('veg');
    expect(parseStatedDiet('non-veg mat dena')).toBe('veg');
    expect(parseStatedDiet('kuch spicy veg bhejo 300 ke andar')).toBe('veg');
    expect(parseStatedDiet('non veg biryani bhejo')).toBeNull();
    expect(parseStatedDiet('jain khana')).toBe('jain');

    expect(isClearOrderFoodRequest('kuch spicy veg bhejo 300 ke andar, peanuts mat dalna')).toBe(true);
  });
});
