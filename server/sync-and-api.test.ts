import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { handleApiRequest } from './api';
import { constantTimeEqual, verifySyncAuth } from './auth';
import { LocalD1Database } from './d1-local';
import { extractDkpId, fetchAndEnrichFromDigikala, fetchDigikalaProductFromEdge } from './digikala';
import { handleSeoRequest } from './seo';
import workerHandler from '../worker/index';

const MIGRATION_PATH = path.resolve(process.cwd(), 'migrations/0001_init.sql');

function createTestDb(): LocalD1Database {
  const db = new LocalD1Database(':memory:');
  db.applyMigration(MIGRATION_PATH);
  return db;
}

test('constantTimeEqual compares strings accurately', () => {
  assert.equal(constantTimeEqual('secret-token-123', 'secret-token-123'), true);
  assert.equal(constantTimeEqual('secret-token-123', 'secret-token-124'), false);
  assert.equal(constantTimeEqual('short', 'much-longer-token'), false);
});

test('verifySyncAuth returns 503 when unset, 401 when invalid, and passes for valid headers', () => {
  const unset = verifySyncAuth(new Headers(), undefined);
  assert.equal(unset.authorized, false);
  if (!unset.authorized) assert.equal(unset.status, 503);

  const missing = verifySyncAuth(new Headers(), 'my-secret');
  assert.equal(missing.authorized, false);
  if (!missing.authorized) assert.equal(missing.status, 401);

  const wrong = verifySyncAuth(new Headers({ Authorization: 'Bearer nope' }), 'my-secret');
  assert.equal(wrong.authorized, false);
  if (!wrong.authorized) assert.equal(wrong.status, 401);

  const bearerOk = verifySyncAuth(new Headers({ Authorization: 'Bearer my-secret' }), 'my-secret');
  assert.equal(bearerOk.authorized, true);

  const headerOk = verifySyncAuth(new Headers({ 'X-Admin-Sync-Token': 'my-secret' }), 'my-secret');
  assert.equal(headerOk.authorized, true);
});

test('Public APIs never leak server-only columns and hide is_visible=0 items', async () => {
  const db = createTestDb();
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, image_url, gallery_images_json, specs_json,
        description, price_toman, stock_status, warranty, is_featured, is_visible,
        updated_at, created_at, source_url, reference_price_toman, margin_percent, manual_price_lock
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      'p1',
      'rtx-4070-super',
      'کارت گرافیک RTX 4070 Super',
      'ASUS',
      'قطعات اصلی کامپیوتر',
      '/images/gpu-card.svg',
      '[]',
      '[{"label":"VRAM","value":"12GB"}]',
      'توضیح محصول',
      52000000,
      'in_stock',
      '۳۶ ماه گارانتی',
      1,
      1,
      now,
      now,
      'https://secret-source.internal/p1',
      48000000,
      8.3,
      0
    )
    .run();

  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, price_toman, stock_status, is_visible, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('p-hidden', 'hidden-item', 'کالای مخفی', 'MSI', 'مانیتور', 10000000, 'in_stock', 0, now, now)
    .run();

  const catalogRes = await handleApiRequest(new Request('http://localhost/api/catalog'), db, {});
  assert.equal(catalogRes.status, 200);
  const catalogJson = (await catalogRes.json()) as { items: Array<Record<string, unknown>> };
  assert.equal(catalogJson.items.length, 1);

  const item = catalogJson.items[0];
  assert.equal(item.id, 'p1');
  assert.equal('source_url' in item, false);
  assert.equal('reference_price_toman' in item, false);
  assert.equal('margin_percent' in item, false);
  assert.equal('manual_price_lock' in item, false);

  const hiddenDetailRes = await handleApiRequest(
    new Request('http://localhost/api/products/hidden-item'),
    db,
    {}
  );
  assert.equal(hiddenDetailRes.status, 404);

  const visibleDetailRes = await handleApiRequest(
    new Request('http://localhost/api/products/rtx-4070-super'),
    db,
    {}
  );
  assert.equal(visibleDetailRes.status, 200);
  const detailJson = (await visibleDetailRes.json()) as { item: Record<string, unknown> };
  assert.equal('source_url' in detailJson.item, false);
  assert.equal('reference_price_toman' in detailJson.item, false);
});

test('Sync endpoint enforces Golden Rule, manual_price_lock, secret stripping, and replace mode', async () => {
  const db = createTestDb();
  const env = { ADMIN_SYNC_TOKEN: 'super-secret-sync-token' };

  // Unauthorized check must return 401 before doing anything
  const unauthRes = await handleApiRequest(
    new Request('http://localhost/api/sync/import-from-source', { method: 'POST' }),
    db,
    env
  );
  assert.equal(unauthRes.status, 401);

  // Initial sync with confidential Site 1 fields that must NOT be stored
  const initialSyncReq = new Request('http://localhost/api/sync/import-from-source', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Sync-Token': 'super-secret-sync-token',
    },
    body: JSON.stringify({
      items: [
        {
          id: 'item-1',
          name: 'مانیتور ASUS ROG Swift',
          category: 'مانیتور',
          brand: 'ASUS',
          slug: 'asus-rog-swift',
          sourceUrl: 'https://site1.internal/1',
          currentPriceToman: 40000000,
          marginPercent: 5,
          customerQuoteToman: 42000000,
          stockStatus: 'in_stock',
          warranty: '۲۴ ماه',
          shopCostToman: 35000000,
          notes: 'حاشیه سود سری',
          barcodes: ['123456'],
          lastPriceToman: 39000000,
          histories: [{ price: 39000000 }],
        },
        {
          id: 'item-2',
          name: 'کیبورد مکانیکال',
          category: 'تجهیزات گیمینگ',
          currentPriceToman: 5000000,
        },
      ],
    }),
  });

  const firstRes = await handleApiRequest(initialSyncReq, db, env);
  assert.equal(firstRes.status, 200);
  const firstReport = (await firstRes.json()) as { upsertedCount: number };
  assert.equal(firstReport.upsertedCount, 2);

  // Simulate storefront enrichment + manual_price_lock = 1 on item-1
  await db
    .prepare(
      `UPDATE products SET
        slug = 'custom-enriched-slug',
        brand = 'ASUS ROG',
        description = 'توضیحات تکمیلی ویترین',
        specs_json = '[{"label":"پنل","value":"OLED"}]',
        is_featured = 1,
        manual_price_lock = 1,
        price_toman = 43500000
      WHERE id = 'item-1'`
    )
    .run();

  // Second sync in replace mode: item-1 price updates in Site 1, item-2 is omitted -> deleted
  const secondSyncReq = new Request('http://localhost/api/sync/import-from-source', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer super-secret-sync-token',
    },
    body: JSON.stringify({
      mode: 'replace',
      items: [
        {
          id: 'item-1',
          name: 'مانیتور ASUS ROG Swift جدید',
          category: 'مانیتور',
          brand: 'OVERRIDE_SHOULD_IGNORE',
          slug: 'override-slug-should-ignore',
          description: 'override desc should ignore',
          sourceUrl: 'https://site1.internal/1-updated',
          currentPriceToman: 45000000,
          marginPercent: 7.5,
          customerQuoteToman: 48000000,
          stockStatus: 'call',
        },
      ],
    }),
  });

  const secondRes = await handleApiRequest(secondSyncReq, db, env);
  assert.equal(secondRes.status, 200);
  const secondReport = (await secondRes.json()) as { upsertedCount: number; deletedCount: number };
  assert.equal(secondReport.upsertedCount, 1);
  assert.equal(secondReport.deletedCount, 1);

  // Verify Golden Rule & manual_price_lock in DB directly
  const row = await db
    .prepare('SELECT * FROM products WHERE id = ?')
    .bind('item-1')
    .first<Record<string, unknown>>();
  assert.ok(row);
  assert.equal(row.name, 'مانیتور ASUS ROG Swift جدید');
  assert.equal(row.slug, 'custom-enriched-slug');
  assert.equal(row.brand, 'ASUS ROG');
  assert.equal(row.description, 'توضیحات تکمیلی ویترین');
  assert.equal(row.is_featured, 1);
  assert.equal(row.manual_price_lock, 1);
  // Locked price_toman stayed 43500000 while reference_price_toman updated to 45000000
  assert.equal(row.price_toman, 43500000);
  assert.equal(row.reference_price_toman, 45000000);
  assert.equal(row.margin_percent, 7.5);
  assert.equal(row.stock_status, 'call');

  const deletedRow = await db.prepare('SELECT * FROM products WHERE id = ?').bind('item-2').first();
  assert.equal(deletedRow, null);

  // Check health reflects updated counts & lastSyncedAt
  const healthRes = await handleApiRequest(new Request('http://localhost/api/health'), db, env);
  const health = (await healthRes.json()) as { ok: boolean; lastSyncedAt: string | null };
  assert.equal(health.ok, true);
  assert.ok(health.lastSyncedAt);
});

test('Hero banner endpoints enforce admin auth, support image uploads, and serve public active slides', async () => {
  const db = createTestDb();
  const env = { ADMIN_SYNC_TOKEN: 'banner-admin-secret' };

  // Buyers / unauthenticated requests must be rejected on all admin banner endpoints
  const unauthGet = await handleApiRequest(new Request('http://localhost/api/admin/banners'), db, env);
  assert.equal(unauthGet.status, 401);

  const unauthPost = await handleApiRequest(
    new Request('http://localhost/api/admin/banners', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_url: '/images/banner-gpu.svg' }),
    }),
    db,
    env
  );
  assert.equal(unauthPost.status, 401);

  // Admin creates an active uploaded data-URI banner linked to a category tab
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const createRes = await handleApiRequest(
    new Request('http://localhost/api/admin/banners', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'banner-admin-secret',
      },
      body: JSON.stringify({
        title: 'بنر کارت گرافیک',
        image_url: `data:image/png;base64,${tinyPngBase64}`,
        target_type: 'category',
        target_value: 'قطعات اصلی کامپیوتر',
        is_active: true,
      }),
    }),
    db,
    env
  );
  assert.equal(createRes.status, 201);
  const createdJson = (await createRes.json()) as { item: { id: string; image_url: string } };
  assert.ok(createdJson.item.id);
  assert.ok(createdJson.item.image_url.startsWith('/api/banners/image/'));

  // Admin creates an inactive banner (must stay hidden from public /api/banners)
  const inactiveRes = await handleApiRequest(
    new Request('http://localhost/api/admin/banners', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer banner-admin-secret',
      },
      body: JSON.stringify({
        title: 'بنر پیش‌نویس مخفی',
        image_url: '/images/banner-laptop.svg',
        target_type: 'category',
        target_value: 'لپ‌تاپ',
        is_active: false,
      }),
    }),
    db,
    env
  );
  assert.equal(inactiveRes.status, 201);

  // Public /api/banners returns only active slides along with totalCount
  const publicRes = await handleApiRequest(new Request('http://localhost/api/banners'), db, env);
  assert.equal(publicRes.status, 200);
  const publicJson = (await publicRes.json()) as {
    items: Array<{ id: string; image_url: string; target_type: string; target_value: string }>;
    totalCount: number;
  };
  assert.equal(publicJson.items.length, 1);
  assert.equal(publicJson.totalCount, 2);
  assert.equal(publicJson.items[0].target_type, 'category');
  assert.equal(publicJson.items[0].target_value, 'قطعات اصلی کامپیوتر');

  // Public image binary endpoint returns PNG bytes
  const imgRes = await handleApiRequest(
    new Request(`http://localhost${publicJson.items[0].image_url}`),
    db,
    env
  );
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('Content-Type'), 'image/png');
  const buf = new Uint8Array(await imgRes.arrayBuffer());
  assert.ok(buf.length > 10);

  // Admin lists both banners (active + inactive)
  const adminListRes = await handleApiRequest(
    new Request('http://localhost/api/admin/banners', {
      headers: { 'X-Admin-Sync-Token': 'banner-admin-secret' },
    }),
    db,
    env
  );
  assert.equal(adminListRes.status, 200);
  const adminList = (await adminListRes.json()) as { items: Array<{ id: string }> };
  assert.equal(adminList.items.length, 2);

  // Admin deletes first banner (remaining banner is inactive, so items=0 while totalCount=1)
  const delRes = await handleApiRequest(
    new Request(`http://localhost/api/admin/banners/${encodeURIComponent(createdJson.item.id)}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Sync-Token': 'banner-admin-secret' },
    }),
    db,
    env
  );
  assert.equal(delRes.status, 200);

  const afterDelPublic = await handleApiRequest(new Request('http://localhost/api/banners'), db, env);
  const afterDelJson = (await afterDelPublic.json()) as { items: unknown[]; totalCount: number };
  assert.equal(afterDelJson.items.length, 0);
  assert.equal(afterDelJson.totalCount, 1);
});

test('Migration 0004 seeds 3 default hero banners once and keeps deleted banners deleted', async () => {
  const db = new LocalD1Database(':memory:');
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0002_hero_banners.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0004_default_banners.sql'));

  const firstRes = await handleApiRequest(new Request('http://localhost/api/banners'), db, {});
  assert.equal(firstRes.status, 200);
  const firstJson = (await firstRes.json()) as {
    items: Array<{ id: string }>;
    totalCount: number;
    seeded: boolean;
  };
  assert.equal(firstJson.items.length, 3);
  assert.equal(firstJson.totalCount, 3);
  assert.equal(firstJson.seeded, true);

  // Re-applying migration when rows exist must not duplicate or overwrite
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0004_default_banners.sql'));
  const secondRes = await handleApiRequest(new Request('http://localhost/api/banners'), db, {});
  const secondJson = (await secondRes.json()) as { items: Array<{ id: string }>; totalCount: number };
  assert.equal(secondJson.items.length, 3);

  // Admin deletes all 3 default banners
  const env = { ADMIN_SYNC_TOKEN: 'banner-admin-secret' };
  for (const banner of firstJson.items) {
    const delRes = await handleApiRequest(
      new Request(`http://localhost/api/admin/banners/${encodeURIComponent(banner.id)}`, {
        method: 'DELETE',
        headers: { 'X-Admin-Sync-Token': 'banner-admin-secret' },
      }),
      db,
      env
    );
    assert.equal(delRes.status, 200);
  }

  // Re-applying migration 0004 must NOT resurrect deleted banners
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0004_default_banners.sql'));
  const afterDeleteRes = await handleApiRequest(new Request('http://localhost/api/banners'), db, {});
  const afterDeleteJson = (await afterDeleteRes.json()) as {
    items: unknown[];
    totalCount: number;
    seeded: boolean;
  };
  assert.equal(afterDeleteJson.items.length, 0);
  assert.equal(afterDeleteJson.totalCount, 0);
  assert.equal(afterDeleteJson.seeded, true);
});

test('First-login admin password setup stores salted PBKDF2 hash, enforces brute-force lockout, and protects sessions', async () => {
  const db = createTestDb();

  // Initially no password is configured
  const statusBefore = await handleApiRequest(
    new Request('http://localhost/api/admin/auth-status'),
    db,
    {}
  );
  assert.equal(statusBefore.status, 200);
  assert.deepEqual(await statusBefore.json(), { configured: false });

  // Reject short passwords
  const shortRes = await handleApiRequest(
    new Request('http://localhost/api/admin/setup-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: '123' }),
    }),
    db,
    {}
  );
  assert.equal(shortRes.status, 400);

  // First-login setup succeeds and returns a session token
  const setupRes = await handleApiRequest(
    new Request('http://localhost/api/admin/setup-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'MyStrongAdmin#2026' }),
    }),
    db,
    {}
  );
  assert.equal(setupRes.status, 201);
  const setupJson = (await setupRes.json()) as { sessionToken: string };
  assert.ok(setupJson.sessionToken.length >= 32);

  // Verify DB never stores plaintext password
  const credRow = await db
    .prepare('SELECT password_hash, salt, iterations FROM admin_credentials WHERE id = ?')
    .bind('primary')
    .first<{ password_hash: string; salt: string; iterations: number }>();
  assert.ok(credRow);
  assert.notEqual(credRow.password_hash, 'MyStrongAdmin#2026');
  assert.equal(credRow.password_hash.length, 64);
  assert.equal(credRow.salt.length, 32);
  assert.equal(credRow.iterations, 100000);

  // Subsequent setup attempts must be blocked with 409 Conflict
  const secondSetup = await handleApiRequest(
    new Request('http://localhost/api/admin/setup-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'AttackerPassword123' }),
    }),
    db,
    {}
  );
  assert.equal(secondSetup.status, 409);

  // Session token grants access to admin endpoints
  const authedRes = await handleApiRequest(
    new Request('http://localhost/api/admin/banners', {
      headers: { 'X-Admin-Session': setupJson.sessionToken },
    }),
    db,
    {}
  );
  assert.equal(authedRes.status, 200);

  // Logout revokes the session token immediately
  const logoutRes = await handleApiRequest(
    new Request('http://localhost/api/admin/logout', {
      method: 'POST',
      headers: { 'X-Admin-Session': setupJson.sessionToken },
    }),
    db,
    {}
  );
  assert.equal(logoutRes.status, 200);

  const afterLogoutRes = await handleApiRequest(
    new Request('http://localhost/api/admin/banners', {
      headers: { 'X-Admin-Session': setupJson.sessionToken },
    }),
    db,
    {}
  );
  assert.equal(afterLogoutRes.status, 401);

  // Wrong password attempts trigger 429 lockout after 5 failures
  for (let i = 0; i < 4; i++) {
    const failRes = await handleApiRequest(
      new Request('http://localhost/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'WrongPassword' }),
      }),
      db,
      {}
    );
    assert.equal(failRes.status, 401);
  }

  const lockRes = await handleApiRequest(
    new Request('http://localhost/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'WrongPassword' }),
    }),
    db,
    {}
  );
  assert.equal(lockRes.status, 429);
});

test('Migration 0005, modular WebP media upload/serve/cleanup, SEO editing, and Sync image protection', async () => {
  const db = new LocalD1Database(':memory:');
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0001_init.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0005_product_seo_and_media.sql'));
  // Re-applying 0005 must remain idempotent via d1_migrations tracking
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0005_product_seo_and_media.sql'));

  const env = { ADMIN_SYNC_TOKEN: 'phase2-secret-token' };

  // Seed two products via Site 1 sync
  const syncRes = await handleApiRequest(
    new Request('http://localhost/api/sync/import-from-source', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'phase2-secret-token',
      },
      body: JSON.stringify({
        items: [
          {
            id: 'p-100',
            name: 'گرافیک RTX 5080',
            slug: 'rtx-5080',
            category: 'قطعات اصلی کامپیوتر',
            imageUrl: 'https://site1.example/rtx5080.jpg',
            sourceUrl: 'https://www.digikala.com/product/dkp-12345678/',
            currentPriceToman: 90000000,
          },
          {
            id: 'p-200',
            name: 'رم DDR5 32GB',
            slug: 'ram-ddr5-32gb',
            category: 'حافظه و ارتقا',
            currentPriceToman: 12000000,
          },
        ],
      }),
    }),
    db,
    env
  );
  assert.equal(syncRes.status, 200);

  // Reject invalid MIME type on upload-image
  const badUploadRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-100/upload-image', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'phase2-secret-token',
      },
      body: JSON.stringify({
        dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      }),
    }),
    db,
    env
  );
  assert.equal(badUploadRes.status, 400);

  // Upload valid minimal WebP container (RIFF + size + WEBP)
  const validWebpBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    0x0e, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
  const validWebpBase64 = Buffer.from(validWebpBytes).toString('base64');

  const uploadRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-100/upload-image', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'phase2-secret-token',
      },
      body: JSON.stringify({
        dataUrl: `data:image/webp;base64,${validWebpBase64}`,
        altText: 'نمای روبه‌روی کارت گرافیک RTX 5080',
        setAsPrimary: true,
      }),
    }),
    db,
    env
  );
  assert.equal(uploadRes.status, 201);
  const uploadJson = (await uploadRes.json()) as {
    image: { id: string; url: string };
    image_url: string;
    gallery_images: string[];
  };
  assert.ok(uploadJson.image.url.startsWith('/api/products/image/'));
  assert.equal(uploadJson.image_url, uploadJson.image.url);

  // Serve public WebP image with immutable cache header
  const serveRes = await handleApiRequest(
    new Request(`http://localhost${uploadJson.image.url}`),
    db,
    env
  );
  assert.equal(serveRes.status, 200);
  assert.equal(serveRes.headers.get('Content-Type'), 'image/webp');
  assert.equal(serveRes.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');

  // Admin PATCH updates SEO fields & checks slug uniqueness
  const duplicateSlugRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-100', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'phase2-secret-token',
      },
      body: JSON.stringify({ slug: 'ram-ddr5-32gb' }),
    }),
    db,
    env
  );
  assert.equal(duplicateSlugRes.status, 409);

  const patchRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-100', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'phase2-secret-token',
      },
      body: JSON.stringify({
        slug: 'rtx-5080-custom-slug',
        seo_title: 'خرید کارت گرافیک RTX 5080 با گارانتی اصلی',
        seo_description: 'بررسی مشخصات فنی و قیمت روز کارت گرافیک RTX 5080 در فروشگاه اگزو تک.',
        image_alt: 'کارت گرافیک RTX 5080 گیمینگ',
        description: 'توضیحات اختصاصی سئوشده',
        specs: [{ group: 'پردازنده گرافیکی', label: 'حافظه', value: '16GB GDDR7' }],
      }),
    }),
    db,
    env
  );
  assert.equal(patchRes.status, 200);

  // Re-sync from Site 1: custom /api/products/image/... & SEO fields MUST be preserved while price updates
  const resyncRes = await handleApiRequest(
    new Request('http://localhost/api/sync/import-from-source', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'phase2-secret-token',
      },
      body: JSON.stringify({
        items: [
          {
            id: 'p-100',
            name: 'گرافیک RTX 5080 آپدیت قیمت',
            category: 'قطعات اصلی کامپیوتر',
            imageUrl: 'https://site1.example/new-overwriting-attempt.jpg',
            sourceUrl: 'https://www.digikala.com/product/dkp-12345678/',
            currentPriceToman: 95000000,
          },
        ],
      }),
    }),
    db,
    env
  );
  assert.equal(resyncRes.status, 200);

  // Public detail endpoint returns SEO fields, updated price, preserved custom image_url, and MEDIA_BASE_URL support
  const detailRes = await handleApiRequest(
    new Request('http://localhost/api/products/rtx-5080-custom-slug'),
    db,
    { ...env, MEDIA_BASE_URL: 'https://cdn.vps.example/' }
  );
  assert.equal(detailRes.status, 200);
  const detailJson = (await detailRes.json()) as { item: Record<string, unknown> };
  assert.equal(detailJson.item.price_toman, 95000000);
  assert.equal(detailJson.item.seo_title, 'خرید کارت گرافیک RTX 5080 با گارانتی اصلی');
  assert.equal(detailJson.item.image_alt, 'کارت گرافیک RTX 5080 گیمینگ');
  assert.equal(
    detailJson.item.image_url,
    `https://cdn.vps.example${uploadJson.image.url}`
  );
  assert.equal('manual_price_lock' in detailJson.item, false);

  // Removing the uploaded image from gallery via PATCH cleans up product_images row
  const removeImgPatch = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-100', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'phase2-secret-token',
      },
      body: JSON.stringify({
        image_url: '',
        gallery_images: [],
      }),
    }),
    db,
    env
  );
  assert.equal(removeImgPatch.status, 200);
  const imgAfterCleanup = await handleApiRequest(
    new Request(`http://localhost${uploadJson.image.url}`),
    db,
    env
  );
  assert.equal(imgAfterCleanup.status, 404);
});

test('Digikala enrichment tries v1 then v2, preserves price/stock/manual description, and fails safely on 403/429', async () => {
  const db = new LocalD1Database(':memory:');
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0001_init.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0005_product_seo_and_media.sql'));

  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, image_url, gallery_images_json, specs_json,
        description, price_toman, stock_status, is_visible, source_url, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      'dk-prod',
      'dk-prod-slug',
      'کیبورد تست',
      '',
      'تجهیزات گیمینگ',
      '',
      '[]',
      '[]',
      'توضیحات دستی سئو ادمین',
      7500000,
      'in_stock',
      1,
      'https://www.digikala.com/product/dkp-987654/',
      now,
      now
    )
    .run();

  // 1. Both v1 and v2 return 429 -> must NOT clear or alter existing price or description
  const rateLimited = await fetchAndEnrichFromDigikala(db, 'dk-prod', {
    fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
  });
  assert.equal(rateLimited.ok, false);
  if (!rateLimited.ok) {
    assert.equal(rateLimited.status, 429);
  }
  const afterFailRow = await db
    .prepare('SELECT price_toman, description FROM products WHERE id = ?')
    .bind('dk-prod')
    .first<{ price_toman: number; description: string }>();
  assert.equal(afterFailRow?.price_toman, 7500000);
  assert.equal(afterFailRow?.description, 'توضیحات دستی سئو ادمین');

  // 2. v1 returns 403 -> falls back to v2 -> succeeds, fills brand/gallery/specs without overwriting manual description or price
  const calledUrls: string[] = [];
  const enriched = await fetchAndEnrichFromDigikala(db, 'dk-prod', {
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      calledUrls.push(url);
      if (url.includes('/v1/products/987654/')) {
        return new Response('Forbidden', { status: 403 });
      }
      return new Response(
        JSON.stringify({
          data: {
            product: {
              brand: { title_en: 'Razer', title_fa: 'ریزر' },
              images: {
                main: { url: ['https://dkstatic.example/main.jpg'] },
                list: [
                  { url: ['https://dkstatic.example/main.jpg'] },
                  { url: ['https://dkstatic.example/side.jpg'] },
                ],
              },
              specifications: [
                {
                  title: 'مشخصات کلی',
                  attributes: [{ title: 'نوع اتصال', values: ['سیمی', 'بی‌سیم'] }],
                },
              ],
              review: { description: '<p>توضیحات دیجیکالا</p>' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  assert.equal(calledUrls.length, 2);
  assert.ok(calledUrls[0].includes('/v1/products/987654/'));
  assert.ok(calledUrls[1].includes('/v2/product/987654/'));
  assert.equal(enriched.ok, true);
  if (enriched.ok) {
    assert.equal(enriched.endpointUsed, 'v2');
    assert.equal(enriched.item.brand, 'Razer');
    assert.deepEqual(enriched.item.gallery_images, [
      'https://dkstatic.example/main.jpg',
      'https://dkstatic.example/side.jpg',
    ]);
    assert.equal(enriched.item.image_url, 'https://dkstatic.example/main.jpg');
    assert.equal(enriched.item.specs.length, 1);
    assert.equal(enriched.item.specs[0].value, 'سیمی، بی‌سیم');
    // Existing manual description and price remain untouched
    assert.equal(enriched.item.description, 'توضیحات دستی سئو ادمین');
    assert.equal(enriched.item.price_toman, 7500000);
    assert.ok(enriched.item.digikala_synced_at.length > 0);
  }
});

test('extractDkpId and fetchDigikalaProductFromEdge handle Persian digits, redirects, cookie jars, HTML responses, and genuine 404', async () => {
  assert.equal(extractDkpId('۱۲۳۴۵۶'), '123456');
  assert.equal(extractDkpId('https://www.digikala.com/product/dkp-۹۸۷۶۵۴/mouse'), '987654');
  assert.equal(extractDkpId('https://site.example/?product_id=456789'), '456789');
  assert.equal(extractDkpId('https://api.digikala.com/v1/products/321654/'), '321654');
  assert.equal(extractDkpId('https://example.com/no-id-here'), null);

  // Genuine 404 on both endpoints stops after round 0 (2 calls, not 4)
  let notFoundCalls = 0;
  const notFoundRes = await fetchDigikalaProductFromEdge('555111', async () => {
    notFoundCalls++;
    return new Response(JSON.stringify({ status: 404 }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  assert.equal(notFoundRes.json, null);
  assert.equal(notFoundRes.lastStatus, 404);
  assert.equal(notFoundCalls, 2);

  // Redirect + Set-Cookie + HTML fallback -> round 1 succeeds with cookie jar
  let step = 0;
  const seenCookies: string[] = [];
  const redirectRes = await fetchDigikalaProductFromEdge('777888', async (_url, init) => {
    step++;
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    seenCookies.push(hdrs['Cookie'] || '');

    if (step === 1) {
      return new Response(null, {
        status: 302,
        headers: {
          location: '/v2/product/777888/',
          'set-cookie': 'dk_session=abc123; Path=/; HttpOnly',
        },
      });
    }

    return new Response(
      JSON.stringify({
        status: 200,
        data: { product: { id: 777888, images: { main: { url: ['https://dk.example/1.jpg'] } } } },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });

  assert.ok(redirectRes.json);
  assert.equal(step, 2);
  assert.equal(seenCookies[1], 'dk_session=abc123');
});

test('Migration 0006 adds updated_at to app_meta idempotently alongside 0004', async () => {
  const db = new LocalD1Database(':memory:');
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0001_init.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0002_hero_banners.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0003_admin_auth.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0004_default_banners.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0005_product_seo_and_media.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0006_site_settings.sql'));
  // Re-applying 0006 must stay idempotent via d1_migrations
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0006_site_settings.sql'));

  const colsRes = await db.prepare('PRAGMA table_info(app_meta)').all<{ name: string }>();
  const colNames = colsRes.results.map((c) => c.name);
  assert.ok(colNames.includes('key'));
  assert.ok(colNames.includes('value'));
  assert.ok(colNames.includes('updated_at'));

  const migRow = await db
    .prepare('SELECT name FROM d1_migrations WHERE name = ?')
    .bind('0006_site_settings.sql')
    .first<{ name: string }>();
  assert.equal(migRow?.name, '0006_site_settings.sql');
});

test('Public and admin siteSettings endpoints enforce auth, validate limits & URLs, and propagate to catalog', async () => {
  const db = createTestDb();
  const env = { ADMIN_SYNC_TOKEN: 'settings-admin-secret' };

  // Public defaults on /api/catalog and /api/settings
  const pubSettingsRes = await handleApiRequest(new Request('http://localhost/api/settings'), db, env);
  assert.equal(pubSettingsRes.status, 200);
  const pubSettingsJson = (await pubSettingsRes.json()) as {
    settings: {
      featuredSection: { enabled: boolean; title: string; limit: number };
      storeContact: { phone: string };
    };
  };
  assert.equal(pubSettingsJson.settings.featuredSection.enabled, true);
  assert.equal(pubSettingsJson.settings.featuredSection.limit, 4);
  assert.ok(pubSettingsJson.settings.storeContact.phone.length > 0);

  const catalogDefaultRes = await handleApiRequest(new Request('http://localhost/api/catalog'), db, env);
  assert.equal(catalogDefaultRes.status, 200);
  const catalogDefaultJson = (await catalogDefaultRes.json()) as {
    siteSettings?: { featuredSection: { limit: number } };
  };
  assert.equal(catalogDefaultJson.siteSettings?.featuredSection.limit, 4);

  // Unauthenticated admin access must return 401
  const unauthGet = await handleApiRequest(new Request('http://localhost/api/admin/settings'), db, env);
  assert.equal(unauthGet.status, 401);

  const unauthPut = await handleApiRequest(
    new Request('http://localhost/api/admin/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featuredSection: { enabled: false, title: 'x', subtitle: '', limit: 4 } }),
    }),
    db,
    env
  );
  assert.equal(unauthPut.status, 401);

  // Validation rejects out-of-range or non-integer limits
  for (const badLimit of [0, 13, 4.5]) {
    const badLimitRes = await handleApiRequest(
      new Request('http://localhost/api/admin/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Sync-Token': 'settings-admin-secret',
        },
        body: JSON.stringify({
          featuredSection: { enabled: true, title: 'پیشنهاد ویژه', subtitle: '', limit: badLimit },
        }),
      }),
      db,
      env
    );
    assert.equal(badLimitRes.status, 400);
  }

  // Validation rejects empty title and dangerous URL schemes (javascript: / data:)
  const emptyTitleRes = await handleApiRequest(
    new Request('http://localhost/api/admin/settings', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'settings-admin-secret',
      },
      body: JSON.stringify({
        featuredSection: { enabled: true, title: '   ', subtitle: '', limit: 6 },
      }),
    }),
    db,
    env
  );
  assert.equal(emptyTitleRes.status, 400);

  for (const badUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    const xssRes = await handleApiRequest(
      new Request('http://localhost/api/admin/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Sync-Token': 'settings-admin-secret',
        },
        body: JSON.stringify({
          storeContact: {
            phone: '021-88990011',
            workingHours: '۱۰ تا ۲۰',
            address: 'تهران',
            telegramUrl: badUrl,
            whatsappUrl: 'https://wa.me/989120000000',
            consultationNote: 'مشاوره رایگان',
          },
        }),
      }),
      db,
      env
    );
    assert.equal(xssRes.status, 400);
  }

  // Valid PUT persists settings with updated_at and propagates to /api/catalog
  const validPutRes = await handleApiRequest(
    new Request('http://localhost/api/admin/settings', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'settings-admin-secret',
      },
      body: JSON.stringify({
        featuredSection: {
          enabled: false,
          title: 'منتخب سخت‌افزار گیمینگ',
          subtitle: 'ارسال فوری به سراسر کشور',
          limit: 8,
        },
        storeContact: {
          phone: '۰۲۱-۷۷۸۸۹۹۰۰',
          workingHours: 'همه‌روزه ۹ تا ۲۱',
          address: 'تهران، خیابان ولیعصر، پلاک ۱۲',
          telegramUrl: 'https://t.me/exotech_store',
          whatsappUrl: 'https://wa.me/989121112233',
          consultationNote: 'پیش از ثبت سفارش موجودی را استعلام بگیرید.',
        },
      }),
    }),
    db,
    env
  );
  assert.equal(validPutRes.status, 200);

  const metaRow = await db
    .prepare('SELECT value, updated_at FROM app_meta WHERE key = ?')
    .bind('featured_section')
    .first<{ value: string; updated_at: string }>();
  assert.ok(metaRow);
  assert.ok(metaRow.updated_at.length > 0);

  const catalogUpdatedRes = await handleApiRequest(new Request('http://localhost/api/catalog'), db, env);
  assert.equal(catalogUpdatedRes.status, 200);
  const catalogUpdatedJson = (await catalogUpdatedRes.json()) as {
    siteSettings?: {
      featuredSection: { enabled: boolean; title: string; limit: number };
      storeContact: { phone: string; telegramUrl: string };
    };
  };
  assert.equal(catalogUpdatedJson.siteSettings?.featuredSection.enabled, false);
  assert.equal(catalogUpdatedJson.siteSettings?.featuredSection.title, 'منتخب سخت‌افزار گیمینگ');
  assert.equal(catalogUpdatedJson.siteSettings?.featuredSection.limit, 8);
  assert.equal(catalogUpdatedJson.siteSettings?.storeContact.phone, '۰۲۱-۷۷۸۸۹۹۰۰');
  assert.equal(catalogUpdatedJson.siteSettings?.storeContact.telegramUrl, 'https://t.me/exotech_store');
});

test('PATCH /api/admin/products/:id/flags toggles flags safely and featured filter works', async () => {
  const db = createTestDb();
  const env = { ADMIN_SYNC_TOKEN: 'flags-admin-secret' };
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, price_toman, stock_status, is_featured, is_visible,
        updated_at, created_at, reference_price_toman, manual_price_lock
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('p-flag-1', 'gpu-flag-1', 'کارت گرافیک تست', 'ASUS', 'قطعات اصلی کامپیوتر', 55000000, 'in_stock', 0, 1, now, now, 50000000, 1)
    .run();

  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, price_toman, stock_status, is_featured, is_visible,
        updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('p-flag-2', 'cpu-flag-2', 'پردازنده تست', 'Intel', 'قطعات اصلی کامپیوتر', 22000000, 'call', 1, 1, now, now)
    .run();

  // Unauthenticated check
  const unauthRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-flag-1/flags', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_featured: true }),
    }),
    db,
    env
  );
  assert.equal(unauthRes.status, 401);

  // Invalid body check
  const invalidRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-flag-1/flags', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'flags-admin-secret',
      },
      body: JSON.stringify({}),
    }),
    db,
    env
  );
  assert.equal(invalidRes.status, 400);

  // Toggle is_featured=true and is_visible=false on p-flag-1
  const toggleRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products/p-flag-1/flags', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Sync-Token': 'flags-admin-secret',
      },
      body: JSON.stringify({ is_featured: true, is_visible: false }),
    }),
    db,
    env
  );
  assert.equal(toggleRes.status, 200);
  const toggleJson = (await toggleRes.json()) as {
    item: { is_featured: boolean; is_visible: boolean; price_toman: number };
  };
  assert.equal(toggleJson.item.is_featured, true);
  assert.equal(toggleJson.item.is_visible, false);
  assert.equal(toggleJson.item.price_toman, 55000000);

  // Verify price/lock columns were untouched in DB
  const rawRow = await db
    .prepare('SELECT price_toman, stock_status, reference_price_toman, manual_price_lock FROM products WHERE id = ?')
    .bind('p-flag-1')
    .first<{ price_toman: number; stock_status: string; reference_price_toman: number; manual_price_lock: number }>();
  assert.equal(rawRow?.price_toman, 55000000);
  assert.equal(rawRow?.stock_status, 'in_stock');
  assert.equal(rawRow?.reference_price_toman, 50000000);
  assert.equal(rawRow?.manual_price_lock, 1);

  // Filter=featured returns both featured products and accurate counts.featured
  const featuredListRes = await handleApiRequest(
    new Request('http://localhost/api/admin/products?filter=featured', {
      headers: { 'X-Admin-Sync-Token': 'flags-admin-secret' },
    }),
    db,
    env
  );
  assert.equal(featuredListRes.status, 200);
  const featuredListJson = (await featuredListRes.json()) as {
    items: Array<{ id: string }>;
    counts: { all: number; featured: number; hidden: number };
  };
  assert.equal(featuredListJson.counts.all, 2);
  assert.equal(featuredListJson.counts.featured, 2);
  assert.equal(featuredListJson.counts.hidden, 1);
  assert.equal(featuredListJson.items.length, 2);
});

test('POST /api/admin/sync-from-source and GET /api/admin/sync-logs enforce auth, sync from source, and log successes/errors', async () => {
  const db = createTestDb();
  const baseEnv = {
    ADMIN_SYNC_TOKEN: 'admin-sync-secret',
  };

  // Unauthenticated checks
  const unauthSync = await handleApiRequest(
    new Request('http://localhost/api/admin/sync-from-source', { method: 'POST' }),
    db,
    baseEnv
  );
  assert.equal(unauthSync.status, 401);

  const unauthLogs = await handleApiRequest(new Request('http://localhost/api/admin/sync-logs'), db, baseEnv);
  assert.equal(unauthLogs.status, 401);

  // Missing SOURCE_CATALOG_URL returns clear 400
  const missingSourceRes = await handleApiRequest(
    new Request('http://localhost/api/admin/sync-from-source', {
      method: 'POST',
      headers: { 'X-Admin-Sync-Token': 'admin-sync-secret' },
    }),
    db,
    baseEnv
  );
  assert.equal(missingSourceRes.status, 400);

  const fullEnv = {
    ADMIN_SYNC_TOKEN: 'admin-sync-secret',
    SOURCE_CATALOG_URL: 'https://secret-site1.internal/export.json',
    SOURCE_CATALOG_TOKEN: 'top-secret-site1-token',
  };

  const originalFetch = globalThis.fetch;
  try {
    let seenSourceAuthHeader = '';
    globalThis.fetch = (async (_input, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenSourceAuthHeader = hdrs['X-Sync-Secret'] || '';
      return new Response(
        JSON.stringify({
          mode: 'merge',
          items: [
            {
              id: 'sync-item-1',
              name: 'مادربرد ASUS Z790',
              category: 'قطعات اصلی کامپیوتر',
              currentPriceToman: 18500000,
              shopCostToman: 16000000,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const okSyncRes = await handleApiRequest(
      new Request('http://localhost/api/admin/sync-from-source', {
        method: 'POST',
        headers: { 'X-Admin-Sync-Token': 'admin-sync-secret' },
      }),
      db,
      fullEnv
    );
    assert.equal(okSyncRes.status, 200);
    const okReport = (await okSyncRes.json()) as { upsertedCount: number; sourceCount: number };
    assert.equal(okReport.sourceCount, 1);
    assert.equal(okReport.upsertedCount, 1);
    assert.equal(seenSourceAuthHeader, 'top-secret-site1-token');
    assert.equal(JSON.stringify(okReport).includes('top-secret-site1-token'), false);

    // Failed source fetch logs error and strips URLs
    globalThis.fetch = (async () => {
      throw new Error('connect ECONNREFUSED https://secret-site1.internal/export.json');
    }) as typeof fetch;

    const failSyncRes = await handleApiRequest(
      new Request('http://localhost/api/admin/sync-from-source', {
        method: 'POST',
        headers: { 'X-Admin-Sync-Token': 'admin-sync-secret' },
      }),
      db,
      fullEnv
    );
    assert.equal(failSyncRes.status, 502);
    const failJson = (await failSyncRes.json()) as { error: string };
    assert.equal(failJson.error.includes('secret-site1.internal'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Insert 5 more historical logs to ensure GET /api/admin/sync-logs caps at 5
  for (let i = 0; i < 5; i++) {
    await db
      .prepare(
        'INSERT INTO sync_logs (id, synced_at, source_count, upserted_count, deleted_count, status, message) VALUES (?, ?, 1, 1, 0, ?, ?)'
      )
      .bind(`old-log-${i}`, `2025-01-0${i + 1}T00:00:00.000Z`, 'success', 'older')
      .run();
  }

  const logsRes = await handleApiRequest(
    new Request('http://localhost/api/admin/sync-logs', {
      headers: { 'X-Admin-Sync-Token': 'admin-sync-secret' },
    }),
    db,
    fullEnv
  );
  assert.equal(logsRes.status, 200);
  const logsJson = (await logsRes.json()) as {
    lastSuccessfulSyncAt: string | null;
    lastSync: { status: string; message: string } | null;
    logs: Array<{ status: string }>;
  };
  assert.ok(logsJson.lastSuccessfulSyncAt);
  assert.equal(logsJson.logs.length, 5);
  assert.equal(logsJson.lastSync?.status, 'error');
  assert.equal(logsJson.lastSync?.message.includes('secret-site1.internal'), false);
});

const TEST_HTML_TEMPLATE = `<!doctype html>
<html lang="fa" dir="rtl">
  <head>
    <meta charset="UTF-8" />
    <title>Default Title</title>
    <meta name="description" content="Default Description" />
    <meta property="og:title" content="Default OG" />
    <meta property="og:type" content="website" />
    <meta name="twitter:card" content="summary_large_image" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>`;

test('SEO engine enforces smart indexing guard on preview domains and enables full SEO on custom domains', async () => {
  const db = createTestDb();
  const getTemplateHtml = async () => TEST_HTML_TEMPLATE;

  // 1. workers.dev preview domain -> noindex + Disallow: /
  const previewRobots = await handleSeoRequest({
    request: new Request('https://exo-tech-storefront.myuser.workers.dev/robots.txt'),
    db,
    env: {},
    getTemplateHtml,
  });
  assert.ok(previewRobots);
  assert.equal(previewRobots.status, 200);
  assert.equal(previewRobots.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(await previewRobots.text(), 'User-agent: *\nDisallow: /\n');

  const previewHome = await handleSeoRequest({
    request: new Request('https://exo-tech-storefront.myuser.workers.dev/'),
    db,
    env: {},
    getTemplateHtml,
  });
  assert.ok(previewHome);
  assert.equal(previewHome.status, 200);
  assert.equal(previewHome.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  const previewHtml = await previewHome.text();
  assert.ok(previewHtml.includes('<meta name="robots" content="noindex, nofollow" />'));

  // 2. Real custom domain via x-forwarded headers (VPS) -> full SEO + robots.txt Allow + Sitemap
  const vpsRobots = await handleSeoRequest({
    request: new Request('http://127.0.0.1:3000/robots.txt', {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'exotech.ir',
      },
    }),
    db,
    env: {},
    getTemplateHtml,
  });
  assert.ok(vpsRobots);
  assert.equal(vpsRobots.headers.get('X-Robots-Tag'), null);
  const vpsRobotsTxt = await vpsRobots.text();
  assert.ok(vpsRobotsTxt.includes('Allow: /'));
  assert.ok(vpsRobotsTxt.includes('Disallow: /api/'));
  assert.ok(vpsRobotsTxt.includes('Disallow: /aدmin'));
  assert.ok(vpsRobotsTxt.includes('Sitemap: https://exotech.ir/sitemap.xml'));

  // 3. ALLOW_SEARCH_INDEXING='true' overrides temporary domain guard
  const overrideHome = await handleSeoRequest({
    request: new Request('https://preview.pages.dev/'),
    db,
    env: { ALLOW_SEARCH_INDEXING: 'true', PUBLIC_SITE_URL: 'https://shop.exotech.ir' },
    getTemplateHtml,
  });
  assert.ok(overrideHome);
  assert.equal(overrideHome.headers.get('X-Robots-Tag'), null);
  const overrideHtml = await overrideHome.text();
  assert.ok(
    overrideHtml.includes('<meta name="robots" content="index, follow, max-image-preview:large" />')
  );
  assert.ok(overrideHtml.includes('<link rel="canonical" href="https://shop.exotech.ir/" />'));
});

test('SEO engine injects Product SSR, JSON-LD, XSS-safe escaping, Soft-404 handling, Home canonicals, and Sitemap', async () => {
  const db = createTestDb();
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0005_product_seo_and_media.sql'));
  db.applyMigration(path.resolve(process.cwd(), 'migrations/0006_site_settings.sql'));
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, image_url, gallery_images_json, specs_json,
        description, seo_title, seo_description, image_alt, price_toman, stock_status,
        warranty, is_featured, is_visible, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      'prod-seo-1',
      'asus-rtx-4080',
      'کارت گرافیک ASUS </script><script>alert(1)</script> RTX 4080',
      'ASUS',
      'قطعات اصلی کامپیوتر',
      '/api/products/image/img-1',
      JSON.stringify(['/api/products/image/img-1', '/images/gpu-card.svg']),
      JSON.stringify([{ label: 'حافظه', value: '16GB GDDR6X' }]),
      'توضیحات فنی کارت گرافیک رده‌بالا',
      '',
      '',
      'تصویر کارت گرافیک RTX 4080',
      65000000,
      'in_stock',
      '۳۶ ماه گارانتی الماس',
      1,
      1,
      now,
      now
    )
    .run();

  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, price_toman, stock_status, is_visible, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('prod-call-0', 'custom-pc-call', 'سیستم رندرینگ سفارشی', 'MSI', 'لپ‌تاپ', 0, 'call', 1, now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO products (
        id, slug, name, brand, category, price_toman, stock_status, is_visible, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('prod-hidden', 'secret-hidden-gpu', 'کالای مخفی', 'ASUS', 'مانیتور', 10000000, 'in_stock', 0, now, now)
    .run();

  await db
    .prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(
      'store_contact',
      JSON.stringify({
        phone: '021-88990011',
        workingHours: '۹ تا ۱۸',
        address: 'تهران، ولیعصر',
        telegramUrl: 'https://t.me/exotech_test',
        whatsappUrl: 'https://wa.me/989120000000',
        consultationNote: 'مشاوره',
      }),
      now
    )
    .run();

  const env = {
    PUBLIC_SITE_URL: 'https://exotech.ir',
    MEDIA_BASE_URL: 'https://cdn.exotech.ir',
  };
  const getTemplateHtml = async () => TEST_HTML_TEMPLATE;

  // 1. Visible product SSR + JSON-LD + XSS protection
  const prodRes = await handleSeoRequest({
    request: new Request('https://exotech.ir/product/asus-rtx-4080'),
    db,
    env,
    getTemplateHtml,
  });
  assert.ok(prodRes);
  assert.equal(prodRes.status, 200);
  const prodHtml = await prodRes.text();
  assert.ok(prodHtml.includes('<link rel="canonical" href="https://exotech.ir/product/asus-rtx-4080" />'));
  assert.ok(prodHtml.includes('<meta property="og:type" content="product" />'));
  assert.ok(prodHtml.includes('<meta property="og:image" content="https://cdn.exotech.ir/api/products/image/img-1" />'));
  assert.equal(prodHtml.includes('<script>alert(1)</script>'), false);
  assert.ok(prodHtml.includes('\\u003c/script\\u003e'));
  assert.ok(prodHtml.includes('"priceCurrency":"IRR"'));
  assert.ok(prodHtml.includes('"price":650000000'));
  assert.ok(prodHtml.includes('"availability":"https://schema.org/InStock"'));
  assert.ok(prodHtml.includes('"@type":"BreadcrumbList"'));
  assert.ok(prodHtml.includes('<div id="root"></div>'));
  assert.ok(prodHtml.includes('<noscript><div dir="rtl"'));
  assert.ok(prodHtml.includes('<h1 dir="auto">'));
  assert.ok(prodHtml.includes('16GB GDDR6X'));

  // 2. Call-for-price product with price_toman=0 omits price in Offer & uses PreOrder
  const callRes = await handleSeoRequest({
    request: new Request('https://exotech.ir/product/custom-pc-call'),
    db,
    env,
    getTemplateHtml,
  });
  assert.ok(callRes);
  assert.equal(callRes.status, 200);
  const callHtml = await callRes.text();
  assert.ok(callHtml.includes('<div id="root"></div>'));
  assert.ok(callHtml.includes('"availability":"https://schema.org/PreOrder"'));
  assert.equal(callHtml.includes('"priceCurrency"'), false);

  // 3. Soft-404 fix: hidden, missing, or malformed slug returns HTTP 404 + noindex
  for (const badPath of ['/product/secret-hidden-gpu', '/product/does-not-exist', '/product/%E0%A4%A']) {
    const notFoundRes = await handleSeoRequest({
      request: new Request(`https://exotech.ir${badPath}`),
      db,
      env,
      getTemplateHtml,
    });
    assert.ok(notFoundRes);
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    const html404 = await notFoundRes.text();
    assert.ok(html404.includes('<div id="root"></div>'));
    assert.ok(html404.includes('<noscript><div dir="rtl"'));
    assert.ok(html404.includes('محصول یافت نشد | اگزو تک'));
    assert.ok(html404.includes('<meta name="robots" content="noindex, nofollow" />'));
  }

  // 4. Homepage canonicals + Organization/WebSite JSON-LD
  const catHomeRes = await handleSeoRequest({
    request: new Request('https://exotech.ir/?category=%D9%84%D9%BE%E2%80%8C%D8%AA%D8%A7%D9%BE'),
    db,
    env,
    getTemplateHtml,
  });
  assert.ok(catHomeRes);
  const catHomeHtml = await catHomeRes.text();
  assert.ok(catHomeHtml.includes('<div id="root"></div>'));
  assert.ok(catHomeHtml.includes('<noscript><div dir="rtl"'));
  assert.ok(catHomeHtml.includes('<title>قیمت و خرید لپ‌تاپ | اگزو تک</title>'));
  assert.ok(
    catHomeHtml.includes(
      '<link rel="canonical" href="https://exotech.ir/?category=%D9%84%D9%BE%E2%80%8C%D8%AA%D8%A7%D9%BE" />'
    )
  );
  assert.ok(catHomeHtml.includes('"@type":"Organization"'));
  assert.ok(catHomeHtml.includes('021-88990011'));
  assert.ok(catHomeHtml.includes('https://t.me/exotech_test'));
  assert.ok(catHomeHtml.includes('"@type":"SearchAction"'));

  const searchHomeRes = await handleSeoRequest({
    request: new Request('https://exotech.ir/?category=%D9%84%D9%BE%E2%80%8C%D8%AA%D8%A7%D9%BE&q=asus&sort=cheapest&page=2'),
    db,
    env,
    getTemplateHtml,
  });
  assert.ok(searchHomeRes);
  const searchHomeHtml = await searchHomeRes.text();
  assert.ok(searchHomeHtml.includes('<link rel="canonical" href="https://exotech.ir/" />'));

  // 5. Dynamic sitemap.xml includes visible products & categories, excludes hidden products
  const sitemapRes = await handleSeoRequest({
    request: new Request('https://exotech.ir/sitemap.xml'),
    db,
    env,
    getTemplateHtml,
  });
  assert.ok(sitemapRes);
  assert.equal(sitemapRes.status, 200);
  assert.equal(sitemapRes.headers.get('Content-Type'), 'application/xml; charset=utf-8');
  assert.equal(sitemapRes.headers.get('Cache-Control'), 'public, max-age=1800');
  const sitemapXml = await sitemapRes.text();
  assert.ok(sitemapXml.includes('<loc>https://exotech.ir/</loc>'));
  assert.ok(sitemapXml.includes('<loc>https://exotech.ir/product/asus-rtx-4080</loc>'));
  assert.ok(sitemapXml.includes('<loc>https://exotech.ir/product/custom-pc-call</loc>'));
  assert.equal(sitemapXml.includes('secret-hidden-gpu'), false);

  // 6. Cloudflare Worker routes /aدmin and static assets directly to ASSETS, and SEO routes via SEO engine
  let assetsFetchUrls: string[] = [];
  const mockWorkerEnv = {
    DB: db,
    PUBLIC_SITE_URL: 'https://exotech.ir',
    ASSETS: {
      fetch: async (req: Request) => {
        assetsFetchUrls.push(new URL(req.url).pathname);
        return new Response(TEST_HTML_TEMPLATE, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
  };

  const adminRouteRes = await workerHandler.fetch(
    new Request('https://exotech.ir/a%D8%AFmin'),
    mockWorkerEnv
  );
  assert.equal(adminRouteRes.status, 200);
  assert.equal(assetsFetchUrls[0], '/a%D8%AFmin');

  assetsFetchUrls = [];
  const workerProductRes = await workerHandler.fetch(
    new Request('https://exotech.ir/product/asus-rtx-4080'),
    mockWorkerEnv
  );
  assert.equal(workerProductRes.status, 200);
  assert.deepEqual(assetsFetchUrls, ['/index.html']);
  const workerProductHtml = await workerProductRes.text();
  assert.ok(workerProductHtml.includes('<meta property="og:type" content="product" />'));
});



