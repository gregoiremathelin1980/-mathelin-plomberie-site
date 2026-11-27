/**
 * Client unique GéoCompta — toutes les requêtes passent ici.
 * Timeout 8s, 2 retries, validation Zod.
 * **Jamais** `NEXT_PUBLIC_*` pour la clé : uniquement `GEOCOMPTA_API_KEY` côté serveur (Vercel / RSC / route handlers).
 * Appels uniquement depuis Server Components, Route Handlers ou Server Actions — pas depuis `"use client"`.
 */

import { z } from "zod";
import {
  GeocomptaConseilDetailSchema,
  type GeocomptaConseilDetail,
  GeocomptaFeaturedInterventionSchema,
  GeocomptaHomepageSchema,
  type GeocomptaHomepagePayload,
  type GeocomptaFeaturedReview,
  GeocomptaRealisationDetailSchema,
  type GeocomptaRealisationDetail,
  GeocomptaRealisationListItemSchema,
  parseGeocomptaReviewList,
  parseGoogleBusinessProfile,
  type GeocomptaGoogleBusinessProfile,
  GeocomptaSeoPageSchema,
  type GeocomptaSeoPage,
  GeocomptaSitemapDataSchema,
  type GeocomptaSitemapData,
} from "@/lib/api/geocomptaSchemas";

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_RETRIES = 0;

/** Routes homepage / avis : timeout court + 1 seule tentative pour ne pas bloquer le rendu ISR. */
export function getGeocomptaPublicFetchOptions(): { timeoutMs: number; maxAttempts: number } {
  const t = Number(process.env.GEOCOMPTA_PUBLIC_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(t) && t >= 500 && t <= 30000 ? Math.floor(t) : 2500;
  const a = Number(process.env.GEOCOMPTA_PUBLIC_MAX_ATTEMPTS);
  const maxAttempts = Number.isFinite(a) && a >= 1 && a <= 5 ? Math.floor(a) : 1;
  return { timeoutMs, maxAttempts };
}
const FETCH_REVALIDATE_SECONDS = 300;

/**
 * Circuit-breaker : après N échecs consécutifs, on arrête d'appeler l'API pendant `OPEN_DURATION_MS`
 * pour ne pas bloquer le rendu pendant 2,5–5 s à chaque visite.
 */
const CIRCUIT_BREAKER_THRESHOLD = 2;
const CIRCUIT_BREAKER_OPEN_DURATION_MS = 120_000;
let circuitFailCount = 0;
let circuitOpenUntil = 0;

export function isCircuitBreakerOpen(): boolean {
  if (circuitOpenUntil > 0 && Date.now() < circuitOpenUntil) return true;
  if (circuitOpenUntil > 0 && Date.now() >= circuitOpenUntil) {
    circuitOpenUntil = 0;
    circuitFailCount = 0;
  }
  return false;
}

function recordCircuitSuccess(): void {
  circuitFailCount = 0;
  circuitOpenUntil = 0;
}

function recordCircuitFailure(): void {
  circuitFailCount++;
  if (circuitFailCount >= CIRCUIT_BREAKER_THRESHOLD) {
    circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_OPEN_DURATION_MS;
    console.warn(
      `[geocompta] circuit-breaker OUVERT après ${circuitFailCount} échecs — pas d'appels API pendant ${CIRCUIT_BREAKER_OPEN_DURATION_MS / 1000}s`
    );
  }
}

let warnedMissingGeocomptaApiKey = false;

export class GeocomptaApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = "GeocomptaApiError";
  }
}

/**
 * Origine API publique (sans slash final).
 * Ordre : `GEOCOMPTA_BASE_URL` (doc Terramaster / Funnel) → `GEOCOMPTA_API_BASE_URL` → `GEOCOMPTA_API_URL`.
 */
export function getGeocomptaApiBaseUrl(): string | undefined {
  const a = process.env.GEOCOMPTA_BASE_URL?.trim();
  if (a) return a;
  const b = process.env.GEOCOMPTA_API_BASE_URL?.trim();
  if (b) return b;
  return process.env.GEOCOMPTA_API_URL?.trim() || undefined;
}

export function isGeocomptaConfigured(): boolean {
  return Boolean(getGeocomptaApiBaseUrl());
}

function getBaseUrl(): string {
  const raw = getGeocomptaApiBaseUrl();
  if (!raw) {
    throw new Error(
      "GéoCompta : définir GEOCOMPTA_BASE_URL ou GEOCOMPTA_API_BASE_URL (HTTPS, sans slash final, ex. …:8443)"
    );
  }
  return raw.replace(/\/$/, "");
}

/** Bearer : obligatoire si le proxy Funnel l’exige ; jamais exposé au navigateur (pas de NEXT_PUBLIC_*). */
function getAuthHeaders(): Record<string, string> {
  const key = process.env.GEOCOMPTA_API_KEY?.trim();
  if (!key) {
    if (getGeocomptaApiBaseUrl() && !warnedMissingGeocomptaApiKey) {
      warnedMissingGeocomptaApiKey = true;
      console.warn(
        "[geocompta] GEOCOMPTA_BASE_URL (ou équivalent) est défini mais GEOCOMPTA_API_KEY est vide — le proxy peut répondre 401."
      );
    }
    return {};
  }
  return { Authorization: `Bearer ${key}` };
}

/** Joint base + chemin sans double slash (WHATWG URL). */
export function buildGeocomptaUrl(path: string): string {
  const base = getBaseUrl();
  const pathname = path.startsWith("/") ? path : `/${path}`;
  const baseForJoin = base.endsWith("/") ? base : `${base}/`;
  try {
    return new URL(pathname, baseForJoin).toString();
  } catch {
    throw new GeocomptaApiError(`URL GéoCompta invalide (base + path): ${base} + ${pathname}`);
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function abortSignalForTimeout(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

/**
 * GET JSON avec timeout, retry (2 tentatives après l’échec initial = 3 au total), parse Zod.
 * `next.revalidate` : cache fetch Next (5 min par défaut) pour ne pas surcharger le Trigkey.
 */
export async function geocomptaGetJson<S extends z.ZodTypeAny>(
  path: string,
  schema: S,
  options?: { timeoutMs?: number; maxAttempts?: number }
): Promise<z.output<S>> {
  if (isCircuitBreakerOpen()) {
    console.warn(
      "[geocompta] appel ignoré (circuit-breaker ouvert, encore",
      Math.ceil((circuitOpenUntil - Date.now()) / 1000),
      "s) :",
      path
    );
    throw new GeocomptaApiError("circuit-breaker ouvert — appel GéoCompta ignoré", undefined);
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = options?.maxAttempts ?? MAX_RETRIES + 1;
  const url = buildGeocomptaUrl(path);
  const headers: HeadersInit = {
    Accept: "application/json",
    ...getAuthHeaders(),
  };

  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const signal = abortSignalForTimeout(timeoutMs);
    try {
      const res = await fetch(url, {
        method: "GET",
        headers,
        signal,
        next: { revalidate: FETCH_REVALIDATE_SECONDS },
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        if (res.status === 401) {
          console.warn(
            "[geocompta] HTTP 401 — clé Bearer invalide ou GEOCOMPTA_API_KEY absente / incorrecte sur Vercel :",
            path
          );
        } else if (res.status === 404) {
          console.warn(
            "[geocompta] HTTP 404 — route non exposée côté GéoCompta (ne pas la créer dans le vitrine) :",
            path
          );
        } else {
          // Tous les autres statuts (5xx, mais aussi 400, 403, 429…) : aucun échec HTTP muet.
          console.warn("[geocompta] HTTP", res.status, path);
        }
        throw new GeocomptaApiError(
          `GéoCompta HTTP ${res.status} ${path}${body ? `: ${body.slice(0, 200)}` : ""}`,
          res.status
        );
      }

      const json: unknown = await res.json();
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        console.warn(
          "[geocompta] réponse non conforme au schéma :",
          path,
          "—",
          parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join(".") || "(racine)"}: ${i.message}`)
            .join(" | "),
          `(${parsed.error.issues.length} écart(s))`
        );
        // Pas de `recordCircuitFailure()` ici : l'échec est compté une seule fois, après la boucle.
        // Compté deux fois, un seul écart de schéma atteignait le seuil et ouvrait le disjoncteur.
        throw new GeocomptaApiError(
          `GéoCompta schema ${path}: ${parsed.error.message}`,
          res.status,
          parsed.error
        );
      }
      recordCircuitSuccess();
      return parsed.data as z.output<S>;
    } catch (e) {
      lastErr = e;
      // 404 = GéoCompta a répondu (contenu absent côté API, ex. réalisation servie par les
      // fichiers locaux) : ni nouvelle tentative, ni panne comptée par le disjoncteur.
      // Sinon deux 404 pendant le build coupaient tous les appels suivants pendant 120 s.
      if (e instanceof GeocomptaApiError && e.status === 404) throw e;
      // Les GeocomptaApiError (HTTP, schéma) sont déjà journalisées plus haut. Reste ici :
      // timeout, panne réseau (DNS, connexion refusée, TLS) et corps JSON illisible.
      if (!(e instanceof GeocomptaApiError)) {
        const tentative = `tentative ${attempt + 1}/${maxAttempts}`;
        const name = e instanceof Error ? e.name : typeof e;
        if (name === "AbortError" || name === "TimeoutError") {
          console.warn("[geocompta] timeout ou annulation après", timeoutMs, "ms :", url, `(${tentative})`);
        } else {
          const cause = e instanceof Error ? (e as { cause?: unknown }).cause : undefined;
          // `fetch failed` ne dit rien : le motif réel (ENOTFOUND, ECONNREFUSED…) est dans `cause`.
          const c = cause && typeof cause === "object" ? (cause as { code?: unknown; message?: unknown }) : undefined;
          const code = c?.code != null ? String(c.code) : typeof c?.message === "string" ? c.message : undefined;
          console.warn(
            "[geocompta] échec réseau ou JSON illisible :",
            path,
            "—",
            name,
            e instanceof Error ? e.message : String(e),
            code ? `[${code}]` : "",
            `(${tentative})`
          );
        }
      }
      if (attempt < maxAttempts - 1) {
        await sleep(300 * (attempt + 1));
        continue;
      }
    }
  }

  recordCircuitFailure();

  if (lastErr instanceof GeocomptaApiError) throw lastErr;
  if (lastErr instanceof Error) {
    throw new GeocomptaApiError(lastErr.message, undefined, lastErr);
  }
  throw new GeocomptaApiError("GéoCompta: requête échouée", undefined, lastErr);
}

// ——— Endpoints publics (chemins selon spec) ———

export async function fetchGeocomptaHomepage(): Promise<GeocomptaHomepagePayload> {
  const opts = getGeocomptaPublicFetchOptions();
  const data = await geocomptaGetJson("/api/public/homepage", GeocomptaHomepageSchema, opts);
  if (process.env.NODE_ENV === "development") {
    console.info(
      "[geocompta] GET /api/public/homepage → featuredReviews parsed count:",
      data.featuredReviews.length
    );
  }
  return data;
}

export async function fetchGeocomptaRealisationList(): Promise<z.infer<typeof GeocomptaRealisationListItemSchema>[]> {
  const data = await geocomptaGetJson("/api/public/realisations", z.unknown());
  if (Array.isArray(data)) {
    return z.array(GeocomptaRealisationListItemSchema).parse(data);
  }
  if (data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)) {
    return z.array(GeocomptaRealisationListItemSchema).parse((data as { items: unknown[] }).items);
  }
  if (data && typeof data === "object" && Array.isArray((data as { realisations?: unknown }).realisations)) {
    return z.array(GeocomptaRealisationListItemSchema).parse((data as { realisations: unknown[] }).realisations);
  }
  throw new GeocomptaApiError("GéoCompta /realisations: format inattendu");
}

export async function fetchGeocomptaRealisationBySlug(slug: string): Promise<GeocomptaRealisationDetail> {
  const encoded = encodeURIComponent(slug);
  return geocomptaGetJson(`/api/public/realisations/${encoded}`, GeocomptaRealisationDetailSchema);
}

export async function fetchGeocomptaConseilBySlug(slug: string): Promise<GeocomptaConseilDetail> {
  const encoded = encodeURIComponent(slug);
  return geocomptaGetJson(`/api/public/conseils/${encoded}`, GeocomptaConseilDetailSchema);
}

export async function fetchGeocomptaSeoPageBySlug(slug: string): Promise<GeocomptaSeoPage> {
  const encoded = encodeURIComponent(slug);
  return geocomptaGetJson(`/api/public/pages/${encoded}`, GeocomptaSeoPageSchema);
}

/** Extrait le tableau d’avis depuis la réponse JSON brute (tests + `fetchGeocomptaReviewsFull`). */
export function extractReviewsArrayFromPayload(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    const o = data as Record<string, unknown>;
    if (Array.isArray(o.reviews)) return o.reviews;
    if (Array.isArray(o.items)) return o.items;
    if (Array.isArray(o.data)) return o.data;
    if (Array.isArray(o.featuredReviews)) return o.featuredReviews;
    return [];
  }
  throw new GeocomptaApiError("GéoCompta /reviews: format inattendu (racine non-tableau ni objet)");
}

export type GeocomptaReviewsBundle = {
  reviews: GeocomptaFeaturedReview[];
  googleBusinessProfile: GeocomptaGoogleBusinessProfile | null;
  /** Taille du tableau renvoyé par l’API (peut différer de `reviews.length` après filtrage Zod). */
  reviewsReturnedCount: number;
};

/**
 * Réponse v2 possible : `{ reviews, googleBusinessProfile, reviewsReturnedCount }` ; rétrocompat tableau racine.
 * Ne fait pas planter le rendu — bundle vide sur 401, 404, 5xx, timeout ou JSON invalide.
 */
export async function fetchGeocomptaReviewsFull(): Promise<GeocomptaReviewsBundle> {
  try {
    const opts = getGeocomptaPublicFetchOptions();
    const data = await geocomptaGetJson("/api/public/reviews", z.unknown(), opts);
    const raw = extractReviewsArrayFromPayload(data);
    const list = parseGeocomptaReviewList(raw);
    let reviewsReturnedCount = list.length;
    let googleBusinessProfile: GeocomptaGoogleBusinessProfile | null = null;
    if (data && typeof data === "object") {
      const o = data as Record<string, unknown>;
      const rrc = o.reviewsReturnedCount;
      if (typeof rrc === "number" && Number.isFinite(rrc)) {
        reviewsReturnedCount = Math.max(0, Math.floor(rrc));
      } else if (typeof rrc === "string" && /^\d+$/.test(rrc.trim())) {
        reviewsReturnedCount = parseInt(rrc.trim(), 10);
      }
      googleBusinessProfile = parseGoogleBusinessProfile(o.googleBusinessProfile);
    }
    if (process.env.NODE_ENV === "development") {
      console.info(
        "[geocompta] GET /api/public/reviews → parsed:",
        list.length,
        "returnedCount:",
        reviewsReturnedCount,
        "gbp:",
        googleBusinessProfile ? "yes" : "no"
      );
    }
    return { reviews: list, googleBusinessProfile, reviewsReturnedCount };
  } catch (e) {
    const status = e instanceof GeocomptaApiError ? e.status : undefined;
    if (status !== 401 && status !== 404) {
      console.warn("[geocompta] GET /api/public/reviews — bundle vide (erreur):", e instanceof Error ? e.message : e);
    }
    return { reviews: [], googleBusinessProfile: null, reviewsReturnedCount: 0 };
  }
}

/**
 * Liste d’avis seulement — même sémantique qu’avant (dérivé de `fetchGeocomptaReviewsFull`).
 */
export async function fetchGeocomptaReviews(): Promise<GeocomptaFeaturedReview[]> {
  const b = await fetchGeocomptaReviewsFull();
  return b.reviews;
}

export async function fetchGeocomptaInterventions(): Promise<
  z.infer<typeof GeocomptaFeaturedInterventionSchema>[]
> {
  const data = await geocomptaGetJson("/api/public/interventions", z.unknown());
  if (Array.isArray(data)) {
    return z.array(GeocomptaFeaturedInterventionSchema).parse(data);
  }
  if (data && typeof data === "object" && Array.isArray((data as { interventions?: unknown }).interventions)) {
    return z.array(GeocomptaFeaturedInterventionSchema).parse((data as { interventions: unknown[] }).interventions);
  }
  throw new GeocomptaApiError("GéoCompta /interventions: format inattendu");
}

export async function fetchGeocomptaSitemap(): Promise<GeocomptaSitemapData> {
  const raw = await geocomptaGetJson("/api/public/sitemap", z.unknown());
  return GeocomptaSitemapDataSchema.parse(raw);
}
