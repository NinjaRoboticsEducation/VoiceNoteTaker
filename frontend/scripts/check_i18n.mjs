#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const i18nDir = path.resolve(__dirname, '../src/i18n');
const locales = ['en', 'ja', 'zh-Hant', 'zh-Hans'];

function flattenKeys(obj, prefix = '') {
  const keys = new Map();
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      for (const [nestedKey, nestedVal] of flattenKeys(v, fullKey)) {
        keys.set(nestedKey, nestedVal);
      }
    } else {
      keys.set(fullKey, v);
    }
  }
  return keys;
}

const maps = new Map();
let hasErrors = false;

for (const locale of locales) {
  const filePath = path.join(i18nDir, `${locale}.json`);
  if (!fs.existsSync(filePath)) {
    console.error(`Missing locale file: ${filePath}`);
    hasErrors = true;
    continue;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const flat = flattenKeys(parsed);
    maps.set(locale, flat);
    for (const [key, val] of flat.entries()) {
      if (typeof val !== 'string' || val.trim().length === 0) {
        console.error(`[${locale}] Empty or non-string translation at key: ${key}`);
        hasErrors = true;
      }
    }
  } catch (err) {
    console.error(`Failed to parse ${filePath}:`, err);
    hasErrors = true;
  }
}

if (maps.has('en')) {
  const baseKeys = new Set(maps.get('en').keys());
  for (const locale of locales) {
    if (locale === 'en' || !maps.has(locale)) continue;
    const currentKeys = new Set(maps.get(locale).keys());
    const missing = [...baseKeys].filter((k) => !currentKeys.has(k));
    const extra = [...currentKeys].filter((k) => !baseKeys.has(k));
    if (missing.length > 0) {
      console.error(`[${locale}] Missing ${missing.length} key(s) compared to en.json:\n  - ${missing.join('\n  - ')}`);
      hasErrors = true;
    }
    if (extra.length > 0) {
      console.error(`[${locale}] Extra ${extra.length} key(s) not in en.json:\n  - ${extra.join('\n  - ')}`);
      hasErrors = true;
    }
  }
}

if (hasErrors) {
  process.exit(1);
}

const totalKeys = maps.get('en')?.size ?? 0;
console.log(`i18n parity check passed: ${locales.join(', ')} each have ${totalKeys} identical non-empty keys.`);
