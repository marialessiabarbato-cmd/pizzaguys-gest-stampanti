/**
 * Test in loco del 3/11: le salse diventano prodotti veri (categoria "Salse"), pagate a parte,
 * con riga e prezzo autonomi sul conto e in comanda alla Cucina (il routing parte da CUCINA:
 * vedi defaultWorkCenterForCategory nell'Edge). Prezzo provvisorio 1 € per tutte: la lista
 * definitiva arriva dal cliente. Idempotente: salta categoria e prodotti già presenti.
 * Poi incrementa schemaVersion: l'Edge riceve il menu aggiornato al prossimo heartbeat.
 *
 *   pnpm --filter @pizzaguys/db patch:salse
 */
import { and, eq } from "drizzle-orm";
import { createDb, closeAllDb } from "./client.js";
import { brands, categories, locations, productPrices, products } from "./schema/index.js";
import { bumpBrandSchemaVersion } from "./seed-menu-variants.js";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://pizzaguys:pizzaguys@localhost:5432/pizzaguys_cloud";

export const SALSE_CATEGORY = { name: "Salse", colorHex: "#F97316", defaultVatRate: 10 as const };
export const SALSE_PRICE = 1;
/** Salse standard già in uso come aggiunte (F7). Elenco completo da chiedere al cliente. */
export const SALSE: string[] = ["Mayo", "Mayo paprika", "Mayo porcini", "Ketchup", "Salsa Barbecue"];

async function main() {
  const db = createDb(DATABASE_URL);
  const brand = await db.query.brands.findFirst({ where: eq(brands.slug, "pizza-guys") });
  if (!brand) throw new Error("Brand non trovato");

  const allCategories = await db.select().from(categories).where(eq(categories.brandId, brand.id));
  let category = allCategories.find(
    (c) => (c.name?.it ?? "").trim().toLowerCase() === SALSE_CATEGORY.name.toLowerCase(),
  );
  if (!category) {
    const nextOrder = allCategories.reduce((m, c) => Math.max(m, c.sortOrder ?? 0), -1) + 1;
    [category] = await db
      .insert(categories)
      .values({
        brandId: brand.id,
        name: { it: SALSE_CATEGORY.name },
        colorHex: SALSE_CATEGORY.colorHex,
        defaultVatRate: SALSE_CATEGORY.defaultVatRate,
        hold: false,
        dessert: false,
        sortOrder: nextOrder,
      })
      .returning();
    console.log(`+ Categoria "${SALSE_CATEGORY.name}"`);
  }
  if (!category) throw new Error("Categoria Salse non creata");

  const brandLocations = await db.select().from(locations).where(eq(locations.brandId, brand.id));
  const existing = await db.select().from(products).where(eq(products.categoryId, category.id));
  const have = new Set(existing.map((p) => (p.name?.it ?? "").trim().toLowerCase()));
  let added = 0;
  let order = existing.reduce((m, p) => Math.max(m, p.sortOrder ?? 0), -1) + 1;
  for (const name of SALSE) {
    if (have.has(name.toLowerCase())) continue;
    const [product] = await db
      .insert(products)
      .values({
        brandId: brand.id,
        categoryId: category.id,
        name: { it: name },
        basePrice: String(SALSE_PRICE),
        hold: false,
        dessert: false,
        allergenIds: [],
        sortOrder: order++,
      })
      .returning();
    if (!product) continue;
    for (const location of brandLocations) {
      for (const channel of ["TABLE", "TAKEAWAY", "DELIVERY"] as const) {
        const already = await db
          .select()
          .from(productPrices)
          .where(
            and(
              eq(productPrices.productId, product.id),
              eq(productPrices.locationId, location.id),
              eq(productPrices.channel, channel),
            ),
          );
        if (already.length > 0) continue;
        await db.insert(productPrices).values({
          productId: product.id,
          locationId: location.id,
          channel,
          price: String(SALSE_PRICE),
        });
      }
    }
    added += 1;
    console.log(`  + ${name} (${SALSE_PRICE} €)`);
  }

  if (added > 0 || !allCategories.includes(category)) {
    await bumpBrandSchemaVersion(db, brand.id);
    console.log(`✓ Salse aggiornate (${added} prodotti nuovi). L'Edge riceve il menu entro ~60 s.`);
  } else {
    console.log("Nessuna novità: le salse erano già presenti.");
  }
}

main()
  .then(() => closeAllDb())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
