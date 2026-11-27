/**
 * Cache Next (ISR) + fallback fichier pour les lectures GéoCompta.
 */

import { cache } from "react";
import { unstable_cache } from "next/cache";
import { ZodError } from "zod";
import {
  fetchGeocomptaConseilBySlug,
  fetchGeocomptaHomepage,
  fetchGeocomptaRealisationBySlug,
  fetchGeocomptaRealisationList,
  fetchGeocomptaReviewsFull,
  fetchGeocomptaSeoPageBySlug,
  fetchGeocomptaSitemap,
  isGeocomptaConfigured,
} from "@/lib/api/geocomptaClient";
import { buildHomepagePayloadFromFiles } from "@/lib/api/geocomptaHomepageFallback";
import type {
  GeocomptaConseilDetail,
  GeocomptaGoogleBusinessProfile,
  GeocomptaRealisationDetail,
  GeocomptaSeoPage,
  GeocomptaSitemapData,
} from "@/lib/api/geocomptaSchemas";
import type { ReviewEntry } from "@/lib/site-data";

/**
 * Résumé court d'une erreur pour le journal : les écarts Zod (format changé côté API) sont
 * levés après `geocomptaGetJson` et n'y sont donc pas journalisés.
 */
function describeError(e: unknown): string {
  if (e instanceof ZodError) {
    const shown = e.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "(racine)"}: ${i.message}`)
      .join(" | ");
    return `format inattendu — ${shown} (${e.issues.length} écart(s))`;
  }
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

const DEFAULT_REVIEWS_CACHE_SECONDS = 900;
const DEFAULT_HOME_REVALIDATE_SECONDS = 1800;

/**
 * ISR de la page `/` et durée `unstable_cache` pour `GET /api/public/homepage`.
 * Doit être **≤** au créneau de sync GéoCompta (ex. avis toutes les 30 min → 1800 s),
 * sinon la rotation d’avis ne suit pas les nouvelles données malgré un pool `/reviews` à jour.
 */
export function getGeocomptaHomeRevalidateSeconds(): number {
  const raw = process.env.GEOCOMPTA_HOME_REVALIDATE_SECONDS;
  const n = raw != null && raw.trim() !== "" ? Number(raw) : NaN;
  if (Number.isFinite(n) && n >= 60 && n <= 86_400) return Math.floor(n);
  return DEFAULT_HOME_REVALIDATE_SECONDS;
}

function getReviewsCacheRevalidate(): number {
  const raw = process.env.GEOCOMPTA_REVIEWS_CACHE_SECONDS;
  const n = raw != null && raw.trim() !== "" ? Number(raw) : NaN;
  if (Number.isFinite(n) && n >= 60 && n <= 86_400) return Math.floor(n);
  return DEFAULT_REVIEWS_CACHE_SECONDS;
}

function mapGeocomptaReviewsToEntries(
  list: Awaited<ReturnType<typeof fetchGeocomptaReviewsFull>>["reviews"]
): ReviewEntry[] {
  return list.map((r) => ({
    author: r.author,
    rating: r.rating,
    text: r.text,
    date: r.date,
    source: r.source,
  }));
}

export type GeocomptaReviewCacheBundle = {
  pool: ReviewEntry[];
  googleBusinessProfile: GeocomptaGoogleBusinessProfile | null;
};

async function loadReviewBundleFromApi(): Promise<GeocomptaReviewCacheBundle> {
  const full = await fetchGeocomptaReviewsFull();
  return {
    pool: mapGeocomptaReviewsToEntries(full.reviews),
    googleBusinessProfile: full.googleBusinessProfile,
  };
}

/**
 * Pool `/api/public/reviews` + agrégat fiche Google (même cache ISR).
 * Si le cache contient un pool vide alors que l’API peut répondre, on retente sans `unstable_cache`.
 */
export async function getCachedGeocomptaReviewBundle(): Promise<GeocomptaReviewCacheBundle> {
  if (!isGeocomptaConfigured()) return { pool: [], googleBusinessProfile: null };
  const revalidate = getReviewsCacheRevalidate();
  /** Un seul passage API par fenêtre de cache : évite un doublon coûteux quand le pool est vide. */
  return unstable_cache(
    async () => loadReviewBundleFromApi(),
    ["geocompta-reviews-bundle-v1"],
    { revalidate, tags: ["geocompta-reviews"] }
  )();
}

export async function getCachedGeocomptaReviewPool(): Promise<ReviewEntry[]> {
  const { pool } = await getCachedGeocomptaReviewBundle();
  return pool;
}

export async function getCachedGeocomptaHomepage() {
  const revalidate = getGeocomptaHomeRevalidateSeconds();
  try {
    return await unstable_cache(
      async () => {
        try {
          return await fetchGeocomptaHomepage();
        } catch (e) {
          console.warn("[geocompta] GET /api/public/homepage échoué → fallback fichiers:", e);
          return buildHomepagePayloadFromFiles();
        }
      },
      ["geocompta-homepage-v3"],
      { revalidate, tags: ["geocompta-homepage"] }
    )();
  } catch (e) {
    console.warn("[geocompta] cache homepage (unstable_cache) échoué → fallback fichiers:", e);
    return buildHomepagePayloadFromFiles();
  }
}

/**
 * Budget d'appels : GéoCompta limite `/api/public/*` à 60 requêtes par minute et par IP
 * (au-delà : HTTP 429, qui ouvre le disjoncteur). Un build prérend ~40 conseils et réalisations
 * locaux ; chacun interrogeait l'API 2 à 3 fois (generateMetadata + page, un échec n'étant pas
 * mis en cache par `unstable_cache`) pour n'obtenir qu'un 404. Deux garde-fous ci-dessous :
 * 1. `dedupe` : un seul appel par slug et par rendu ;
 * 2. `hasLocalContent` : pas d'appel du tout quand le sitemap API ne liste pas le slug.
 */
const dedupe: <F extends (...args: never[]) => unknown>(fn: F) => F =
  typeof cache === "function" ? cache : (fn) => fn;

export type GeocomptaSlugLookupOptions = {
  /**
   * `true` si le site possède déjà ce contenu en fichier local. L'API n'est alors interrogée
   * que si son sitemap liste le slug (contenu publié côté GéoCompta, prioritaire sur le fichier).
   * Sans contenu local, l'API est toujours interrogée : un contenu tout juste publié reste trouvé
   * même si le sitemap en cache (1 h) ne le liste pas encore.
   */
  hasLocalContent?: boolean;
};

/** `false` uniquement si le sitemap API a été lu et ne liste pas le slug ; `true` dans le doute. */
async function mayExistInApi(kind: "conseils" | "realisations", slug: string): Promise<boolean> {
  const data = await getCachedGeocomptaSitemapData();
  if (!data) return true;
  return data[kind].some((entry) => entry.slug === slug);
}

const loadRealisation = dedupe(
  async (slug: string, hasLocalContent: boolean): Promise<GeocomptaRealisationDetail | null> => {
    if (!isGeocomptaConfigured()) return null;
    if (hasLocalContent && !(await mayExistInApi("realisations", slug))) return null;
    try {
      return await unstable_cache(
        async () => fetchGeocomptaRealisationBySlug(slug),
        ["geocompta-realisation", slug],
        { revalidate: 86400, tags: ["geocompta-realisations"] }
      )();
    } catch {
      return null;
    }
  }
);

export async function tryGetCachedGeocomptaRealisation(
  slug: string,
  options?: GeocomptaSlugLookupOptions
): Promise<GeocomptaRealisationDetail | null> {
  return loadRealisation(slug, options?.hasLocalContent === true);
}

const loadConseil = dedupe(
  async (slug: string, hasLocalContent: boolean): Promise<GeocomptaConseilDetail | null> => {
    if (!isGeocomptaConfigured()) return null;
    if (hasLocalContent && !(await mayExistInApi("conseils", slug))) return null;
    try {
      return await unstable_cache(
        async () => fetchGeocomptaConseilBySlug(slug),
        ["geocompta-conseil", slug],
        { revalidate: 86400, tags: ["geocompta-conseils"] }
      )();
    } catch {
      return null;
    }
  }
);

export async function tryGetCachedGeocomptaConseil(
  slug: string,
  options?: GeocomptaSlugLookupOptions
): Promise<GeocomptaConseilDetail | null> {
  return loadConseil(slug, options?.hasLocalContent === true);
}

const loadSeoPage = dedupe(async (slug: string): Promise<GeocomptaSeoPage | null> => {
  if (!isGeocomptaConfigured()) return null;
  try {
    return await unstable_cache(
      async () => fetchGeocomptaSeoPageBySlug(slug),
      ["geocompta-seo-page", slug],
      { revalidate: 86400, tags: ["geocompta-seo-pages"] }
    )();
  } catch {
    return null;
  }
});

export async function tryGetCachedGeocomptaSeoPage(slug: string): Promise<GeocomptaSeoPage | null> {
  return loadSeoPage(slug);
}

/** Slugs pour /p/[slug] dérivés du sitemap API */
/** Slugs réalisations connus côté API (pré-rendu) */
export async function getCachedGeocomptaRealisationSlugs(): Promise<string[]> {
  if (!isGeocomptaConfigured()) return [];
  try {
    const list = await unstable_cache(
      async () => fetchGeocomptaRealisationList(),
      ["geocompta-realisations-list-v1"],
      { revalidate: 3600, tags: ["geocompta-realisations"] }
    )();
    return list.map((r) => r.slug).filter(Boolean);
  } catch (e) {
    console.warn("[geocompta] liste des réalisations API ignorée (repli : aucun slug API) :", describeError(e));
    return [];
  }
}

/** Données `GET /api/public/sitemap` (pages, réalisations, conseils + dates). */
export async function getCachedGeocomptaSitemapData(): Promise<GeocomptaSitemapData | null> {
  if (!isGeocomptaConfigured()) return null;
  try {
    return await unstable_cache(
      async () => fetchGeocomptaSitemap(),
      ["geocompta-sitemap-data-v2"],
      { revalidate: 3600, tags: ["geocompta-sitemap"] }
    )();
  } catch (e) {
    console.warn("[geocompta] sitemap API ignoré (repli : aucune donnée API) :", describeError(e));
    return null;
  }
}

export async function getCachedGeocomptaPPageSlugs(): Promise<string[]> {
  const data = await getCachedGeocomptaSitemapData();
  return data?.pages.map((p) => p.slug).filter(Boolean) ?? [];
}
