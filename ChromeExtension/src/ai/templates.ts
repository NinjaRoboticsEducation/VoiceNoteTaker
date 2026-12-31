import type { ScriptTemplate } from '../types/extension';

export const SPOKEN_SCRIPT_STYLE_RULES =
  'SPOKEN PRESENTATION STYLE RULES (WRITE FOR THE EAR, NOT THE PAGE):\n' +
  '1. Produce natural, plain, conversational spoken prose meant to be read aloud directly to an audience ' +
  "('you', 'we', natural spoken rhythm). Keep sentences clear and breathable (typically 12-25 English words, " +
  'or natural spoken clauses in Japanese/Chinese).\n' +
  '2. NO AI note-taking formatting or stiff written phrasing:\n' +
  "   - Never use dash or colon definitions (e.g., avoid 'VoiceNoteTaker – An AI note-taking tool', " +
  "'Visual Moats: A unique style', or 'Step 1 — Install'). Write complete spoken clauses instead.\n" +
  '   - Never emit fragmented bullet lists or bold lead-in labels in spoken prose (e.g., avoid ' +
  "'- **Fast Setup:** Runs locally in minutes.'). Convert lists into flowing spoken sentences with " +
  "natural verbal signposts ('First, ...', 'Second, ...', 'Next, ...', 'And finally, ...').\n" +
  "   - Never use slash pairs ('fast/accurate', 'and/or') or scatter inline **bold**/*italic* clutter " +
  "inside spoken sentences. Spell them out naturally ('fast and accurate', 'or').\n" +
  '3. Language-specific spoken rewrite examples:\n' +
  "   - English (en): Avoid 'VoiceNoteTaker – An AI note-taking tool' -> " +
  "Write 'VoiceNoteTaker, which is an AI note-taking tool.'\n" +
  "   - Japanese (ja): Use natural spoken です・ます phrasing. Avoid 'VoiceNoteTaker — AIノートツール' " +
  "or '・特徴：高速' -> Write 'VoiceNoteTakerは、AIを活用したノート作成ツールです。'\n" +
  '   - Traditional Chinese (zh-Hant): Use natural spoken phrasing (台灣常用口語講稿風格). ' +
  "Avoid 'VoiceNoteTaker — AI 筆記工具' or '重點一：速度' -> " +
  "Write 'VoiceNoteTaker 是一款 AI 筆記工具，第一個重點就是它的速度很快。'\n" +
  '   - Simplified Chinese (zh-Hans): Use natural spoken phrasing. ' +
  "Avoid 'VoiceNoteTaker — AI 笔记工具' or '重点一：速度' -> " +
  "Write 'VoiceNoteTaker 是一款 AI 笔记工具，第一个重点就是它的速度很快。'\n" +
  '4. Clean separation of annotations vs. spoken lines:\n' +
  "   - Put section headings ONLY on dedicated Markdown heading lines (e.g., '## Opening Hook').\n" +
  '   - If the draft or outline calls for a stage hint or slide reminder, put it ONLY on its own ' +
  "dedicated cue line ('[Cue: ...]' or '> Hint: ...') — NEVER inline inside a spoken sentence.\n" +
  "5. Preserve 100% of the speaker's facts, numbers, names, and authentic voice. Never invent facts.";

export const BUILTIN_TEMPLATES: readonly ScriptTemplate[] = [
  {
    id: 'default_hook_middle_end',
    name: 'Default (Hook -> Middle -> Ending)',
    description:
      'Balanced spoken presentation script with a warm opening hook, clear main points, and a memorable closing takeaway.',
    sections: ['Opening Hook', 'Main Story & Key Points', 'Closing Takeaway'],
    speakingStyle:
      'Warm, clear, direct-to-audience talk with smooth spoken transitions between ideas.',
    isBuiltin: true,
    isCustomized: false,
  },
  {
    id: 'youtube_tutorial',
    name: 'YouTube Tutorial',
    description:
      'Friendly spoken walkthrough guiding viewers from setup through practical tips and a clear next step.',
    sections: [
      'Opening Hook & Why It Matters',
      'Quick Setup Overview',
      'Walkthrough',
      'Practical Tips & Pitfalls to Avoid',
      'Wrap-Up & Next Step',
    ],
    speakingStyle:
      "Friendly creator teaching a viewer step-by-step in conversational sentences ('First, let's...', 'Watch out for...').",
    isBuiltin: true,
    isCustomized: false,
  },
  {
    id: 'reporting_asset_overview',
    name: 'Reporting / Asset Overview',
    description:
      'Plain-English spoken briefing that narrates results, numbers, and next steps naturally instead of reading slide bullets.',
    sections: [
      'Bottom Line Up Front',
      'Key Wins & Numbers',
      'Closer Look at the Details',
      'What Comes Next',
    ],
    speakingStyle:
      'Confident, plain-English spoken briefing — narrating numbers and takeaways naturally instead of reading slide bullets.',
    isBuiltin: true,
    isCustomized: false,
  },
  {
    id: 'short_form_60s',
    name: 'Short-Form Video (60s)',
    description:
      'Tight, punchy spoken script built to deliver smoothly in under 60 seconds.',
    sections: ['Opening Hook', 'Core Insight', 'Punchline & Call to Action'],
    speakingStyle:
      'Tight, punchy, high-energy spoken sentences built to be delivered smoothly in under 60 seconds.',
    isBuiltin: true,
    isCustomized: false,
  },
  {
    id: 'storytelling',
    name: 'Storytelling',
    description:
      'Natural spoken story arc with vivid pacing, a clear turning point, and an authentic reflection.',
    sections: [
      'Setting the Scene',
      'The Challenge',
      'The Turning Point',
      'What I Learned',
    ],
    speakingStyle:
      'Natural narrative cadence with clear pacing, vivid spoken imagery, and an authentic closing reflection.',
    isBuiltin: true,
    isCustomized: false,
  },
  {
    id: 'custom',
    name: 'Custom Outline',
    description: 'Provide your own presentation sections or outline structure.',
    sections: [],
    speakingStyle:
      'Natural, conversational spoken presentation script written to be read aloud smoothly to an audience.',
    isBuiltin: true,
    isCustomized: false,
  },
];

const BUILTIN_IDS = new Set(BUILTIN_TEMPLATES.map((t) => t.id));
const TEMPLATES_STORAGE_KEY = 'vnt_templates_v1';

interface StoredTemplateState {
  builtinOverrides: Record<
    string,
    { name: string; description: string; sections: string[]; speakingStyle?: string }
  >;
  customTemplates: Array<{
    id: string;
    name: string;
    description: string;
    sections: string[];
    speakingStyle?: string;
  }>;
}

const memoryFallback: { data: StoredTemplateState } = {
  data: { builtinOverrides: {}, customTemplates: [] },
};

function hasChromeStorage(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome.storage && chrome.storage.local && chrome.storage.local.get)
  );
}

async function loadStored(): Promise<StoredTemplateState> {
  if (!hasChromeStorage()) {
    return {
      builtinOverrides: { ...memoryFallback.data.builtinOverrides },
      customTemplates: [...memoryFallback.data.customTemplates],
    };
  }
  const result = await chrome.storage.local.get(TEMPLATES_STORAGE_KEY);
  const raw = result?.[TEMPLATES_STORAGE_KEY] as Partial<StoredTemplateState> | undefined;
  return {
    builtinOverrides:
      raw?.builtinOverrides && typeof raw.builtinOverrides === 'object'
        ? raw.builtinOverrides
        : {},
    customTemplates: Array.isArray(raw?.customTemplates) ? raw.customTemplates : [],
  };
}

async function saveStored(state: StoredTemplateState): Promise<void> {
  if (!hasChromeStorage()) {
    memoryFallback.data = {
      builtinOverrides: { ...state.builtinOverrides },
      customTemplates: [...state.customTemplates],
    };
    return;
  }
  await chrome.storage.local.set({ [TEMPLATES_STORAGE_KEY]: state });
}

function cleanSections(raw: string[]): string[] {
  return raw.map((s) => s.trim()).filter(Boolean);
}

function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, 32) || 'template';
}

export async function listTemplates(): Promise<ScriptTemplate[]> {
  const stored = await loadStored();
  const builtins = BUILTIN_TEMPLATES.map((base): ScriptTemplate => {
    const ov = stored.builtinOverrides[base.id];
    if (!ov) {
      return { ...base, sections: [...base.sections] };
    }
    return {
      id: base.id,
      name: (ov.name || base.name).trim(),
      description: (ov.description ?? base.description).trim(),
      sections: cleanSections(ov.sections ?? base.sections),
      speakingStyle: (ov.speakingStyle || base.speakingStyle).trim(),
      isBuiltin: true,
      isCustomized: true,
    };
  });

  const customs = stored.customTemplates
    .filter((entry) => entry && entry.id && !BUILTIN_IDS.has(entry.id))
    .map((entry): ScriptTemplate => ({
      id: entry.id,
      name: (entry.name || 'Custom Template').trim(),
      description: (entry.description || '').trim(),
      sections: cleanSections(entry.sections || []),
      speakingStyle: (
        entry.speakingStyle ||
        'Natural, conversational spoken presentation script written to be read aloud smoothly to an audience.'
      ).trim(),
      isBuiltin: false,
      isCustomized: false,
    }));

  return [...builtins, ...customs];
}

export async function getTemplate(templateId: string): Promise<ScriptTemplate | null> {
  const target = (templateId || '').trim();
  if (!target) return null;
  const all = await listTemplates();
  return all.find((t) => t.id === target) ?? null;
}

export interface TemplateInput {
  name: string;
  description: string;
  sections: string[];
  speakingStyle?: string;
}

export async function createTemplate(input: TemplateInput): Promise<ScriptTemplate> {
  const name = (input.name || '').trim();
  if (!name) throw new Error('Template name cannot be empty.');
  const sections = cleanSections(input.sections);
  if (sections.length === 0) {
    throw new Error('Template must include at least one section.');
  }

  const stored = await loadStored();
  const suffix = Math.random().toString(16).slice(2, 8);
  const id = `custom-${slugify(name)}-${suffix}`;
  const entry = {
    id,
    name,
    description: (input.description || '').trim(),
    sections,
    speakingStyle: (input.speakingStyle || '').trim(),
  };
  stored.customTemplates.push(entry);
  await saveStored(stored);

  return {
    ...entry,
    speakingStyle:
      entry.speakingStyle ||
      'Natural, conversational spoken presentation script written to be read aloud smoothly to an audience.',
    isBuiltin: false,
    isCustomized: false,
  };
}

export async function updateTemplate(
  templateId: string,
  input: TemplateInput,
): Promise<ScriptTemplate> {
  const target = (templateId || '').trim();
  const name = (input.name || '').trim();
  if (!name) throw new Error('Template name cannot be empty.');
  const sections = cleanSections(input.sections);
  if (target !== 'custom' && sections.length === 0) {
    throw new Error('Template must include at least one section.');
  }

  const stored = await loadStored();
  if (BUILTIN_IDS.has(target)) {
    const base = BUILTIN_TEMPLATES.find((t) => t.id === target)!;
    const ov = {
      name,
      description: (input.description || '').trim(),
      sections,
      speakingStyle: (input.speakingStyle || base.speakingStyle).trim(),
    };
    stored.builtinOverrides[target] = ov;
    await saveStored(stored);
    return {
      id: target,
      ...ov,
      isBuiltin: true,
      isCustomized: true,
    };
  }

  const idx = stored.customTemplates.findIndex((t) => t.id === target);
  if (idx < 0) {
    throw new Error(`Template '${templateId}' not found.`);
  }
  const updated = {
    id: target,
    name,
    description: (input.description || '').trim(),
    sections,
    speakingStyle: (input.speakingStyle || stored.customTemplates[idx].speakingStyle || '').trim(),
  };
  stored.customTemplates[idx] = updated;
  await saveStored(stored);
  return {
    ...updated,
    speakingStyle:
      updated.speakingStyle ||
      'Natural, conversational spoken presentation script written to be read aloud smoothly to an audience.',
    isBuiltin: false,
    isCustomized: false,
  };
}

export async function deleteTemplate(templateId: string): Promise<{
  deleted: boolean;
  resetBuiltin: boolean;
  templates: ScriptTemplate[];
}> {
  const target = (templateId || '').trim();
  const stored = await loadStored();

  if (BUILTIN_IDS.has(target)) {
    delete stored.builtinOverrides[target];
    await saveStored(stored);
    return {
      deleted: true,
      resetBuiltin: true,
      templates: await listTemplates(),
    };
  }

  const before = stored.customTemplates.length;
  stored.customTemplates = stored.customTemplates.filter((t) => t.id !== target);
  if (stored.customTemplates.length === before) {
    throw new Error(`Template '${templateId}' not found.`);
  }
  await saveStored(stored);
  return {
    deleted: true,
    resetBuiltin: false,
    templates: await listTemplates(),
  };
}
