/**
 * Translation target languages, and the script checks that tell whether a page
 * really came back translated.
 *
 * The 22 languages in the Eighth Schedule of the Constitution plus English. The
 * translation is done by Claude, which is not restricted to these, so the list
 * is a PRODUCT choice: the languages Indian legal filings actually need.
 * Widening it is a one-line change here.
 *
 * The BCP-47 codes (`hi-IN`, `ta-IN`, …) are only used to look up a language's
 * script.
 */

export interface SupportedLanguage {
  /** Display name — also what's stored in translation_jobs.target_language. */
  name: string;
  /** BCP-47 code. */
  code: string;
}

export const SUPPORTED_LANGUAGES: SupportedLanguage[] = [
  { name: "English", code: "en-IN" },
  { name: "Hindi", code: "hi-IN" },
  { name: "Assamese", code: "as-IN" },
  { name: "Bengali", code: "bn-IN" },
  { name: "Bodo", code: "brx-IN" },
  { name: "Dogri", code: "doi-IN" },
  { name: "Gujarati", code: "gu-IN" },
  { name: "Kannada", code: "kn-IN" },
  { name: "Kashmiri", code: "ks-IN" },
  { name: "Konkani", code: "kok-IN" },
  { name: "Maithili", code: "mai-IN" },
  { name: "Malayalam", code: "ml-IN" },
  { name: "Manipuri", code: "mni-IN" },
  { name: "Marathi", code: "mr-IN" },
  { name: "Nepali", code: "ne-IN" },
  { name: "Odia", code: "od-IN" },
  { name: "Punjabi", code: "pa-IN" },
  { name: "Sanskrit", code: "sa-IN" },
  { name: "Santali", code: "sat-IN" },
  { name: "Sindhi", code: "sd-IN" },
  { name: "Tamil", code: "ta-IN" },
  { name: "Telugu", code: "te-IN" },
  { name: "Urdu", code: "ur-IN" },
];

/** Display names for the target-language picker. */
export const LANGUAGE_NAMES: string[] = SUPPORTED_LANGUAGES.map((l) => l.name);

/** Case-insensitive lookup, so an older job row or a hand-typed value still resolves. */
export function findLanguage(name: string): SupportedLanguage | undefined {
  const needle = (name || "").trim().toLowerCase();
  return SUPPORTED_LANGUAGES.find((l) => l.name.toLowerCase() === needle);
}

export function isSupportedLanguage(name: string): boolean {
  return findLanguage(name) !== undefined;
}

/** BCP-47 code for a display name, or null if unsupported. */
export function languageCode(name: string): string | null {
  return findLanguage(name)?.code ?? null;
}

/**
 * Writing system for each supported language.
 *
 * Used to tell whether a translation actually happened: a model can return the
 * page structured but still in the source language. Comparing how much
 * source-script text survived into the output catches that, and script is the
 * cheapest reliable signal. Manipuri is written in both Bengali and Meetei
 * Mayek; it is mapped to Bengali. Where a script is unknown the check is skipped
 * rather than guessed.
 */
export type Script =
  | "latin"
  | "devanagari"
  | "bengali"
  | "gujarati"
  | "gurmukhi"
  | "kannada"
  | "malayalam"
  | "odia"
  | "tamil"
  | "telugu"
  | "arabic"
  | "olchiki";

const SCRIPT_BY_CODE: Record<string, Script> = {
  "en-IN": "latin",
  "hi-IN": "devanagari",
  "mr-IN": "devanagari",
  "ne-IN": "devanagari",
  "sa-IN": "devanagari",
  "doi-IN": "devanagari",
  "brx-IN": "devanagari",
  "kok-IN": "devanagari",
  "mai-IN": "devanagari",
  "bn-IN": "bengali",
  "as-IN": "bengali",
  "mni-IN": "bengali",
  "gu-IN": "gujarati",
  "pa-IN": "gurmukhi",
  "kn-IN": "kannada",
  "ml-IN": "malayalam",
  "od-IN": "odia",
  "ta-IN": "tamil",
  "te-IN": "telugu",
  "ur-IN": "arabic",
  "ks-IN": "arabic",
  "sd-IN": "arabic",
  "sat-IN": "olchiki",
};

/** Unicode range for each script, as a character class body. */
const RANGE: Record<Script, string> = {
  latin: "A-Za-z",
  devanagari: "\\u0900-\\u097F",
  bengali: "\\u0980-\\u09FF",
  gujarati: "\\u0A80-\\u0AFF",
  gurmukhi: "\\u0A00-\\u0A7F",
  kannada: "\\u0C80-\\u0CFF",
  malayalam: "\\u0D00-\\u0D7F",
  odia: "\\u0B00-\\u0B7F",
  tamil: "\\u0B80-\\u0BFF",
  telugu: "\\u0C00-\\u0C7F",
  arabic: "\\u0600-\\u06FF\\u0750-\\u077F",
  olchiki: "\\u1C50-\\u1C7F",
};

/** The script a language is written in, or null when we don't know. */
export function scriptOf(code: string): Script | null {
  return SCRIPT_BY_CODE[(code || "").trim()] ?? null;
}

/** How many characters of `script` appear in `text`. */
function countScript(text: string, script: Script): number {
  return (text.match(new RegExp(`[${RANGE[script]}]`, "g")) ?? []).length;
}

/** Every script range except `target`, as a character-class body. */
function foreignClass(target: Script): string {
  return (Object.keys(RANGE) as Script[])
    .filter((s) => s !== target)
    .map((s) => RANGE[s])
    .join("");
}

/** Punctuation and spacing that may sit inside a gloss without ending it. */
const GLOSS_FILLER = "\\s\\u0964\\u0965.,;:'\"\\-–—/&%°";

/**
 * Remove bilingual GLOSSES — source-script text kept deliberately beside its
 * target-language equivalent — so a script census measures translated content
 * rather than preserved labels.
 *
 * This exists because of a 50-page Mathura police case diary. It is a
 * pre-printed government form whose field labels are bilingual on the page, so a
 * faithful English translation legitimately reads:
 *
 *   Case Diary Details / प्रकरण दैनिकी का विवरण
 *   a) Date of Preparing the Case Diary (प्रकरण दैनिकी तैयार करने की दिनांक)
 *
 * Every character in those glosses counted as evidence of an untranslated page.
 * Measured on that document's finished, human-verified output, the region the
 * escalation check scores worst sat at 15.6% Devanagari against a 15% threshold —
 * correct work, one rounding error away from being thrown out and redone on the
 * expensive model. With glosses removed the same region scores 0.3%, while a
 * genuinely untranslated page from the bylaws incident is untouched at 91.1%.
 *
 * Two patterns, both requiring the gloss to be INTRODUCED by target-script text:
 * a parenthetical `English (देवनागरी)` and a slash pair `English / देवनागरी`.
 * That precondition is what keeps this from eating a real passthrough — an
 * untranslated page is source script with nothing introducing it, so nothing
 * matches and its census is unchanged. Removal can therefore only ever LOWER a
 * foreign-script score, never raise one, so it cannot manufacture a new failure.
 */
export function stripGlosses(text: string, target: Script): string {
  const t = `[${RANGE[target]}]`;
  const f = `[${foreignClass(target)}]`;
  return (
    text
      // "English Label (देवनागरी)" → "English Label "
      .replace(
        new RegExp(`(${t}[^()\\n]{0,80}?)\\(([^()\\n]*${f}[^()\\n]*)\\)`, "g"),
        "$1"
      )
      // "English Title / देवनागरी title" → "English Title / "
      .replace(
        new RegExp(`(${t}[^\\n]{0,80}?/\\s*)((?:${f}|[${GLOSS_FILLER}])+)`, "g"),
        "$1"
      )
  );
}

/** Letters that must be present before a script census means anything. */
const MIN_LETTERS_TO_JUDGE = 50;

/**
 * Share of `text`'s letters that are NOT in `code`'s script, or null when there
 * isn't enough text to judge.
 *
 * It asks "does this finished translation still look like the source?". A real
 * translation scores near zero — proper nouns
 * are transliterated, not copied — so anything substantial means the model
 * structured the text without translating it.
 */
export function foreignScriptShare(text: string, code: string): number | null {
  const target = scriptOf(code);
  if (!target) return null;
  let total = 0;
  let native = 0;
  for (const script of Object.keys(RANGE) as Script[]) {
    const n = countScript(text, script);
    total += n;
    if (script === target) native = n;
  }
  if (total < MIN_LETTERS_TO_JUDGE) return null;
  return (total - native) / total;
}
