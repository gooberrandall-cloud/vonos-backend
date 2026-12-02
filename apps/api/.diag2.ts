import { PrismaClient } from '@prisma/client';
import { StoreCatalogService } from './src/modules/store/store-catalog.service';
const prisma = new PrismaClient();
const catalog = new StoreCatalogService(prisma as never);

async function main() {
  const tenants = await prisma.tenant.findMany({ where: { code: { in: ['VISP', 'VSP', 'VW'] }, deletedAt: null }, select: { id: true, code: true } });
  const ids = tenants.map((t) => t.id);
  const rows = await prisma.item.findMany({
    where: { tenantId: { in: ids }, deletedAt: null, sellPrice: { not: null } },
    select: { sku: true, tenant: { select: { code: true } }, quantity: true, locationStock: { select: { quantity: true } }, availableForRetail: true, status: true },
  });
  const uniqueSku = new Set(rows.map((r) => r.sku.trim().toUpperCase()));
  // approximate the testing-mode catalogue: priced retail + VW with stock
  const listed = rows.filter((r) => (r.tenant.code === 'VW' ? (Number(r.quantity) > 0 || r.locationStock.some((l) => l.quantity > 0)) : true));
  const listedSkus = new Set(listed.map((r) => r.sku.trim().toUpperCase()));

  // Walk every page to measure what the storefront's warm-up actually loads.
  let cursor: string | undefined; let pages = 0; const ids2 = new Set<string>();
  for (;;) {
    const page = await catalog.listCatalog({ cursor, limit: 100 });
    pages += 1;
    for (const item of page.items) ids2.add(item.id);
    if (!page.nextCursor || pages > 200) { cursor = undefined; break; }
    cursor = page.nextCursor;
  }
  console.log(JSON.stringify({ pricedRows: rows.length, uniqueSku: uniqueSku.size, listedSkus: listedSkus.size, walkedPages: pages, walkedItems: ids2.size }, null, 2));

  for (const q of ['toyota brake', 'brake toyota', 'camry shock', 'front brake', 'oil filter toyota']) {
    const phrase = await catalog.listCatalog({ search: q, limit: 100 });
    console.log(q, '->', phrase.items.length);
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(async () => { await prisma.$disconnect(); });
