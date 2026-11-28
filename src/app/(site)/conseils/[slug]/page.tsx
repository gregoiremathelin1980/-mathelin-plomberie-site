import { notFound } from "next/navigation";
import Link from "next/link";
import { getConseilBySlug, getConseils, getServiceContent } from "@/lib/content";
import { getRecentInterventions } from "@/lib/site-data";
import { resolveConseilImage } from "@/lib/conseilsMerged";
import { getAdviceImageAlt } from "@/lib/getAdviceImage";
import ArticleTemplate from "@/templates/ArticleTemplate";
import GeocomptaRelatedSection from "@/components/GeocomptaRelatedSection";
import { tryGetCachedGeocomptaConseil, getCachedGeocomptaSitemapData } from "@/lib/api/geocomptaCached";
import { renderConseilMarkdown, renderPublicSeoContent } from "@/lib/renderPublicSeoContent";
import { buildPageMetadata, appendCity } from "@/lib/seo/metaBuilder";
import { isConseilIndexable } from "@/lib/seo/conseilsIndexPolicy";

export const revalidate = 86400;

/** Conseils de la catégorie listée par le service débouchage (`conseilCategories`) : lien retour vers ce service. */
function ServiceLinks({ slug }: { slug: string }) {
  const category = getConseilBySlug(slug)?.category;
  const service = getServiceContent("debouchage-canalisation");
  if (!category || !service || !(service.conseilCategories ?? []).includes(category)) return null;
  return (
    <p className="mt-8 leading-relaxed text-gray-text">
      Service concerné&nbsp;:{" "}
      <Link href={`/services/${service.slug}`} className="font-medium text-primary underline-offset-2 hover:underline">
        {service.title}
      </Link>
    </p>
  );
}

export async function generateStaticParams() {
  const fromFiles = getConseils().map((c) => c.slug);
  const geo = await getCachedGeocomptaSitemapData();
  const fromApi = geo?.conseils.map((x) => x.slug) ?? [];
  const slugs = Array.from(new Set([...fromFiles, ...fromApi])).filter(Boolean);
  return slugs.map((slug) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const api = await tryGetCachedGeocomptaConseil(slug, {
    hasLocalContent: getConseilBySlug(slug) != null,
  });
  if (api) {
    const baseTitle =
      api.seoTitle ?? api.metaTitle ?? appendCity(api.title, api.city);
    const body =
      typeof api.content === "string"
        ? api.content
        : api.content && typeof api.content === "object"
          ? Object.values(api.content as Record<string, unknown>)
              .filter((v) => typeof v === "string")
              .join(" ")
          : "";
    const indexable = isConseilIndexable(slug, body || api.excerpt);
    return buildPageMetadata({
      title: baseTitle,
      description: api.seoDescription ?? api.metaDescription ?? api.excerpt ?? api.title,
      path: `/conseils/${slug}`,
      type: "article",
      image: resolveConseilImage(slug, api.image),
      robots: indexable ? "index, follow" : "noindex, follow",
    });
  }
  const conseil = getConseilBySlug(slug);
  if (!conseil) return {};
  const indexable = isConseilIndexable(slug, conseil.content);
  return buildPageMetadata({
    title: appendCity(conseil.title, conseil.city),
    description: conseil.excerpt ?? conseil.title,
    path: `/conseils/${slug}`,
    type: "article",
    image: resolveConseilImage(slug, conseil.image),
    robots: indexable ? "index, follow" : "noindex, follow",
  });
}

export default async function ConseilDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const api = await tryGetCachedGeocomptaConseil(slug, {
    hasLocalContent: getConseilBySlug(slug) != null,
  });

  if (api) {
    const imageUrl = resolveConseilImage(slug, api.image);
    const recentInterventions = getRecentInterventions();

    return (
      <>
        <ArticleTemplate
          title={api.title}
          date={api.date}
          city={api.city}
          backHref="/conseils"
          backLabel="Retour aux conseils"
          imageUrl={imageUrl}
          imageAlt={api.title}
          recentInterventions={recentInterventions}
        >
          {renderPublicSeoContent(api.content)}
          <ServiceLinks slug={slug} />
        </ArticleTemplate>
        <div className="px-4 pb-16 sm:px-6">
          <div className="mx-auto max-w-3xl">
            <GeocomptaRelatedSection
              relatedPages={api.relatedPages}
              relatedRealisations={api.relatedRealisations}
              relatedAdvice={api.relatedAdvice}
            />
          </div>
        </div>
      </>
    );
  }

  const conseil = getConseilBySlug(slug);
  if (!conseil) notFound();

  const imageUrl = resolveConseilImage(slug, conseil.image);
  const recentInterventions = getRecentInterventions();

  return (
    <ArticleTemplate
      title={conseil.title}
      date={conseil.date}
      city={conseil.city}
      backHref="/conseils"
      backLabel="Retour aux conseils"
      imageUrl={imageUrl}
      imageAlt={getAdviceImageAlt(slug, conseil.title)}
      recentInterventions={recentInterventions}
    >
      {conseil.content ? renderConseilMarkdown(conseil.content) : null}
      <ServiceLinks slug={slug} />
    </ArticleTemplate>
  );
}
