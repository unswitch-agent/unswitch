// Centralized brand & harness configuration.
//
// Change this file to fork or rebrand the personal assistant harness. Technical identifiers
// (envPrefix, storagePrefix, cookieName, bundleId) are locale-invariant; user-facing brand copy
// is keyed by locale so the harness works cleanly in multiple languages.

export const SUPPORTED_LOCALES = [
  { code: "en", label: "English", languageName: "English" },
  { code: "pt-BR", label: "Português (Brasil)", languageName: "Portuguese (Brazil)" },
  { code: "bg", label: "Български", languageName: "Bulgarian" },
  { code: "fr", label: "Français", languageName: "French" },
  { code: "de", label: "Deutsch", languageName: "German" },
  { code: "it", label: "Italiano", languageName: "Italian" },
  { code: "es", label: "Español", languageName: "Spanish" },
] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number]["code"];

export interface LocaleOption {
  code: Locale;
  label: string;
  /** Language name for assistant instructions. */
  languageName: string;
}

export interface BrandCopy {
  name: string;
  tagline: string;
  description: string;
  assistantRole: string;
}

export const BRAND = {
  /** Machine-readable identifier (used in user agents, MCP server name, export filenames, default publisher). */
  id: "unswitch",
  /** Reverse-DNS bundle identifier (macOS app bundle & LaunchAgent label). */
  bundleId: "com.unswitch.app",
  /** Prefix for runtime environment variables (e.g. UNSWITCH_PORT). */
  envPrefix: "UNSWITCH_",
  /** Prefix for browser localStorage keys. */
  storagePrefix: "unswitch.",
  /** Name of the HttpOnly session cookie. */
  cookieName: "unswitch_session",
  /** Default ports for the local runtime and dev web server. */
  defaultPort: 8787,
  defaultWebPort: 5173,
  /** Path to the brand icon served from public/. */
  logoPath: "/logo-symbol.png",
  /** External project links. */
  websiteUrl: "https://unswitch.com",
  repositoryUrl: "https://github.com/unswitch-agent/unswitch",
  issuesUrl: "https://github.com/unswitch-agent/unswitch/issues",
  defaultLocale: "en" as Locale,
  copy: {
    en: {
      name: "Unswitch",
      tagline: "An open-source personal assistant harness for knowledge workers.",
      description: "Local-first personal assistant with memory, skills, plugins, voice, and human-in-the-loop approvals.",
      assistantRole: "a personal assistant",
    },
    "pt-BR": {
      name: "Unswitch",
      tagline: "Um assistente pessoal de código aberto para trabalhadores do conhecimento.",
      description: "Assistente pessoal local com memória, habilidades, plugins, voz e aprovações sob seu controle.",
      assistantRole: "um assistente pessoal",
    },
    bg: {
      name: "Unswitch",
      tagline: "Персонален асистент с отворен код за хора, които работят със знания.",
      description: "Локален персонален асистент с памет, умения, плъгини, глас и одобрения под ваш контрол.",
      assistantRole: "персонален асистент",
    },
    fr: {
      name: "Unswitch",
      tagline: "Un assistant personnel open source pour les métiers du savoir.",
      description: "Assistant personnel local avec mémoire, compétences, plugins, voix et approbations sous votre contrôle.",
      assistantRole: "un assistant personnel",
    },
    de: {
      name: "Unswitch",
      tagline: "Ein persönlicher Open-Source-Assistent für alle, die mit Wissen arbeiten.",
      description: "Lokaler persönlicher Assistent mit Gedächtnis, Fähigkeiten, Plugins, Sprache und Genehmigungen unter Ihrer Kontrolle.",
      assistantRole: "ein persönlicher Assistent",
    },
    it: {
      name: "Unswitch",
      tagline: "Un assistente personale open source per chi lavora con la conoscenza.",
      description: "Assistente personale locale con memoria, abilità, plugin, voce e approvazioni sotto il tuo controllo.",
      assistantRole: "un assistente personale",
    },
    es: {
      name: "Unswitch",
      tagline: "Un asistente personal de código abierto para quienes trabajan con conocimiento.",
      description: "Asistente personal local con memoria, habilidades, plugins, voz y aprobaciones bajo tu control.",
      assistantRole: "un asistente personal",
    },
  } satisfies Record<Locale, BrandCopy>,
} as const;

/** Exact tag, then successively less specific parents. Also used by optional metadata overlays. */
export function* localeParents(tag: string): Generator<string> {
  for (let part = tag; part; part = part.slice(0, Math.max(0, part.lastIndexOf("-")))) {
    yield part;
  }
}

export function normalizeLocale(input?: string | null): Locale {
  if (typeof input !== "string" || !input) return BRAND.defaultLocale;
  const tag = input.trim().replaceAll("_", "-").toLowerCase();
  // Prefer exact or more specific parent tags (e.g. zh-Hant-TW → zh-Hant).
  for (const part of localeParents(tag)) {
    const match = SUPPORTED_LOCALES.find(({ code }) => code.toLowerCase() === part);
    if (match) return match.code;
  }
  // Where only regional variants ship, use the first one registered for that language.
  const language = tag.split("-")[0];
  return SUPPORTED_LOCALES.find(({ code }) => code.toLowerCase().split("-")[0] === language)?.code ?? BRAND.defaultLocale;
}

export function brandCopy(locale?: string | null): BrandCopy {
  return BRAND.copy[normalizeLocale(locale)];
}

export function localeInfo(locale?: string | null): LocaleOption {
  const code = normalizeLocale(locale);
  return SUPPORTED_LOCALES.find((l) => l.code === code) ?? SUPPORTED_LOCALES[0]!;
}

export const envName = (suffix: string) => `${BRAND.envPrefix}${suffix}`;
export const storageKey = (suffix: string) => `${BRAND.storagePrefix}${suffix}`;

/** Returns the configured runtime HTTP port and (by default, or outside production) Vite dev server port. */
export function ownPorts(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
  opts: { includeDevInProd?: boolean } = { includeDevInProd: true },
): number[] {
  const runtimePort = Number(env[envName("PORT")] ?? BRAND.defaultPort);
  const webPort = Number(env[envName("WEB_PORT")] ?? BRAND.defaultWebPort);
  const includeWeb = opts.includeDevInProd !== false || env.NODE_ENV !== "production";
  const ports = includeWeb ? [runtimePort, webPort] : [runtimePort];
  return [...new Set(ports)].filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
}
/** Header carrying the signed v2 per-request HMAC proof (never the raw request key). */
export const REQUEST_KEY_HEADER = `x-${BRAND.id}-key`;
/**
 * What the listener signs to prove itself to a paired page: the page's one-time challenge and
 * the origin of the page being answered. Naming the origin stops a proof obtained from the
 * runtime on one port from satisfying a page that was loaded from another.
 */
export const listenerProofText = (nonce: string, origin: string) => `listener:${nonce}:${origin}`;

/** Domain-separated MAC input for a single authenticated browser request. */
export const browserRequestText = (challenge: string, origin: string, method: string, target: string, digest: string) =>
  JSON.stringify(["unswitch-request-v2", challenge, origin, method, target, digest]);

/** Distinct from both the listener proof and any signed HTTP request. */
export const browserWrapText = (origin: string, install: string, device: string, nonce: string) =>
  JSON.stringify(["unswitch-browser-wrap-v1", origin, install, device, nonce]);
