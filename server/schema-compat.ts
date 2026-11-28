import type { D1DatabaseLike } from './db-types';

const ensuredDbs = new WeakSet<D1DatabaseLike>();

/**
 * Ensures Phase 2 product columns and product_images table exist even on
 * test databases or local DBs where only earlier migrations were applied.
 */
export async function ensureProductPhase2Schema(db: D1DatabaseLike): Promise<void> {
  if (ensuredDbs.has(db)) {
    return;
  }

  let hasAllColumns = false;
  try {
    await db
      .prepare('SELECT seo_title, seo_description, image_alt, digikala_synced_at FROM products LIMIT 0')
      .all();
    hasAllColumns = true;
  } catch {
    hasAllColumns = false;
  }

  if (!hasAllColumns) {
    const tableInfo = await db.prepare('PRAGMA table_info(products)').all<{ name: string }>();
    const existingCols = new Set(tableInfo.results.map((c) => c.name));

    const missingStatements: Array<{ col: string; sql: string }> = [
      { col: 'seo_title', sql: "ALTER TABLE products ADD COLUMN seo_title TEXT DEFAULT ''" },
      { col: 'seo_description', sql: "ALTER TABLE products ADD COLUMN seo_description TEXT DEFAULT ''" },
      { col: 'image_alt', sql: "ALTER TABLE products ADD COLUMN image_alt TEXT DEFAULT ''" },
      { col: 'digikala_synced_at', sql: "ALTER TABLE products ADD COLUMN digikala_synced_at TEXT DEFAULT ''" },
    ];

    for (const item of missingStatements) {
      if (!existingCols.has(item.col)) {
        await db.prepare(item.sql).run();
      }
    }
  }

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS product_images (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'image/webp',
        data_base64 TEXT NOT NULL,
        alt_text TEXT DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`
    )
    .run();

  await db
    .prepare(
      'CREATE INDEX IF NOT EXISTS idx_product_images_product_id ON product_images(product_id, sort_order ASC, created_at ASC)'
    )
    .run();

  ensuredDbs.add(db);
}

const ensuredSettingsDbs = new WeakSet<D1DatabaseLike>();

/**
 * Ensures app_meta table and updated_at column exist for site settings,
 * even on test databases where migration 0004/0006 were not explicitly applied.
 */
export async function ensureSiteSettingsSchema(db: D1DatabaseLike): Promise<void> {
  if (ensuredSettingsDbs.has(db)) {
    return;
  }

  let hasUpdatedAt = false;
  try {
    await db.prepare('SELECT key, value, updated_at FROM app_meta LIMIT 0').all();
    hasUpdatedAt = true;
  } catch {
    hasUpdatedAt = false;
  }

  if (!hasUpdatedAt) {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS app_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`
      )
      .run();

    const tableInfo = await db.prepare('PRAGMA table_info(app_meta)').all<{ name: string }>();
    const existingCols = new Set(tableInfo.results.map((c) => c.name));
    if (!existingCols.has('updated_at')) {
      await db.prepare("ALTER TABLE app_meta ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''").run();
    }
  }

  ensuredSettingsDbs.add(db);
}
