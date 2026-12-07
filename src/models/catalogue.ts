/**
 * The Workers AI catalogue, reduced to what the model check needs: which ids
 * exist and which carry a planned deprecation date.
 *
 * Read through the AI binding (`env.AI.models`), so it needs no API token.
 * `include_deprecated` is not in the binding's types but is passed through to
 * the models search API, which documents it: with it, models whose
 * `planned_deprecation_date` has passed stay listed for three months, so a
 * retired model shows up with its date instead of simply vanishing. A model
 * with a FUTURE date is listed either way, and that property is the advance
 * notice the check can read. Cloudflare also announces retirements in the
 * Workers AI changelog (the 2026-11-20 ones on 2026-11-05, 15 days ahead,
 * https://developers.cloudflare.com/changelog/rss/workers-ai.xml); the
 * property is the same date in a form code can compare.
 */

export interface CatalogueModel {
  name: string;
  /** `YYYY-MM-DD`, or null when none is planned. */
  deprecationDate: string | null;
}

interface SearchObject {
  name: string;
  properties?: Array<{ property_id: string; value: unknown }>;
}

interface ModelsBinding {
  models(params?: Record<string, unknown>): Promise<unknown[]>;
}

/**
 * Fewer than this and the answer is not a catalogue, it is a failure that
 * looks like one: every listed model would read as retired. The catalogue
 * held 52 current models (76 with recent deprecations) on 2026-12-07.
 */
export const MIN_PLAUSIBLE_CATALOGUE = 10;

export async function readCatalogue(
  ai: ModelsBinding
): Promise<Map<string, CatalogueModel>> {
  const results = (await ai.models({
    per_page: 1000,
    include_deprecated: true
  })) as SearchObject[];

  if (!Array.isArray(results) || results.length < MIN_PLAUSIBLE_CATALOGUE) {
    throw new Error(
      `the Workers AI catalogue returned ${Array.isArray(results) ? results.length : "no"} models`
    );
  }

  const catalogue = new Map<string, CatalogueModel>();
  for (const model of results) {
    if (!model?.name) continue;
    const date = model.properties?.find(
      (p) => p.property_id === "planned_deprecation_date"
    )?.value;
    catalogue.set(model.name, {
      name: model.name,
      deprecationDate:
        typeof date === "string" && /^\d{4}-\d{2}-\d{2}/.test(date)
          ? date.slice(0, 10)
          : null
    });
  }
  return catalogue;
}
