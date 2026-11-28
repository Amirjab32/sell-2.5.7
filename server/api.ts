import {
  changeAdminPassword,
  extractSessionToken,
  isAdminPasswordConfigured,
  loginWithAdminPassword,
  logoutAdminSession,
  setupInitialAdminPassword,
  verifyAdminAccess,
} from './admin-auth';
import { verifySyncAuth } from './auth';
import {
  type BannerMutationInput,
  createAdminBanner,
  deleteAdminBanner,
  getBannerImagePayload,
  listAdminBanners,
  listPublicBannersWithStatus,
  reorderAdminBanners,
  updateAdminBanner,
} from './banners';
import {
  getHealthStatus,
  parseCatalogQueryParams,
  queryPublicCatalog,
  queryPublicProductByIdOrSlug,
} from './catalog';
import type { D1DatabaseLike, ServerEnvConfig } from './db-types';
import { fetchAndEnrichFromDigikala } from './digikala';
import { deleteProductImage, getProductImageBinary, uploadProductImage } from './media';
import {
  type AdminProductUpdateInput,
  getAdminProductDetail,
  listAdminProducts,
  updateAdminProduct,
  updateAdminProductFlags,
} from './product-admin';
import { getPublicSiteSettings, validateAndUpdateSiteSettings } from './settings';
import {
  fetchCatalogFromSourceUrl,
  getAdminSyncLogs,
  recordSyncErrorLog,
  runCatalogSync,
} from './sync';
import type { AdminProductFilter } from '../src/types/catalog';

export const API_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Sync-Token, X-Admin-Session',
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...API_CORS_HEADERS,
    },
  });
}

export async function handleApiRequest(
  request: Request,
  db: D1DatabaseLike,
  env: ServerEnvConfig
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: API_CORS_HEADERS,
    });
  }

  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const environment = env.APP_ENV || 'development';

  try {
    // 1. GET /api/health
    if (request.method === 'GET' && pathname === '/api/health') {
      const health = await getHealthStatus(db, environment);
      return jsonResponse(health, 200);
    }

    // 2. GET /api/catalog or /api/products
    if (request.method === 'GET' && (pathname === '/api/catalog' || pathname === '/api/products')) {
      const params = parseCatalogQueryParams(url.searchParams);
      const catalog = await queryPublicCatalog(db, params, environment, env.MEDIA_BASE_URL);
      return jsonResponse(catalog, 200);
    }

    // 2.1. GET /api/settings (Public storefront & contact settings)
    if (request.method === 'GET' && pathname === '/api/settings') {
      const settings = await getPublicSiteSettings(db);
      return jsonResponse({ settings }, 200);
    }

    // 2.5. GET /api/products/image/:id (Public modular WebP product image with CDN immutable cache)
    if (request.method === 'GET') {
      const prodImgMatch = pathname.match(/^\/api\/products\/image\/([^/]+)$/);
      if (prodImgMatch) {
        const imageId = decodeURIComponent(prodImgMatch[1]);
        const payload = await getProductImageBinary(db, imageId);
        if (!payload) {
          return jsonResponse({ error: 'Product image not found' }, 404);
        }
        return new Response(new Uint8Array(payload.bytes), {
          status: 200,
          headers: {
            'Content-Type': payload.mimeType,
            'Cache-Control': 'public, max-age=31536000, immutable',
            ...API_CORS_HEADERS,
          },
        });
      }
    }

    // 3. GET /api/catalog/:idOrSlug or /api/products/:idOrSlug
    if (request.method === 'GET') {
      const detailMatch = pathname.match(/^\/api\/(?:catalog|products)\/([^/]+)$/);
      if (detailMatch) {
        const idOrSlug = decodeURIComponent(detailMatch[1]);
        const detail = await queryPublicProductByIdOrSlug(db, idOrSlug, env.MEDIA_BASE_URL);
        if (!detail) {
          return jsonResponse({ error: 'Product not found' }, 404);
        }
        return jsonResponse(detail, 200);
      }
    }

    // 4. POST /api/sync/import-from-source (Protected)
    if (request.method === 'POST' && pathname === '/api/sync/import-from-source') {
      const authResult = verifySyncAuth(request.headers, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }

      let rawBody: unknown = null;
      const contentType = request.headers.get('Content-Type') ?? '';
      if (contentType.includes('application/json')) {
        const text = await request.text();
        if (text.trim()) {
          try {
            rawBody = JSON.parse(text);
          } catch {
            return jsonResponse({ error: 'Invalid JSON request body' }, 400);
          }
        }
      }

      const bodyObj =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? (rawBody as { items?: unknown; products?: unknown; mode?: 'merge' | 'replace' })
          : null;

      const hasDirectItems =
        Array.isArray(rawBody) ||
        (bodyObj !== null && (Array.isArray(bodyObj.items) || Array.isArray(bodyObj.products)));

      let payloadToSync: unknown;
      if (hasDirectItems) {
        payloadToSync = rawBody;
      } else {
        const sourceUrl = env.SOURCE_CATALOG_URL?.trim();
        if (!sourceUrl) {
          return jsonResponse(
            {
              error:
                'SOURCE_CATALOG_URL is not configured and no direct catalog payload was provided.',
            },
            500
          );
        }
        payloadToSync = await fetchCatalogFromSourceUrl(sourceUrl, env.SOURCE_CATALOG_TOKEN);
      }

      const modeParam = url.searchParams.get('mode');
      const overrideMode =
        modeParam === 'replace' || modeParam === 'merge' ? modeParam : bodyObj?.mode;

      const report = await runCatalogSync(db, payloadToSync, overrideMode);
      return jsonResponse(report, 200);
    }

    // 5. GET /api/banners (Public active hero slides)
    if (request.method === 'GET' && pathname === '/api/banners') {
      const { items, totalCount, seeded } = await listPublicBannersWithStatus(db);
      return jsonResponse({ items, totalCount, seeded }, 200);
    }

    // 6. GET /api/banners/image/:id (Public uploaded banner image binary)
    if (request.method === 'GET') {
      const imgMatch = pathname.match(/^\/api\/banners\/image\/([^/]+)$/);
      if (imgMatch) {
        const bannerId = decodeURIComponent(imgMatch[1]);
        const payload = await getBannerImagePayload(db, bannerId);
        if (!payload) {
          return jsonResponse({ error: 'Banner image not found' }, 404);
        }
        if ('redirectUrl' in payload) {
          return Response.redirect(new URL(payload.redirectUrl, url.origin).toString(), 302);
        }
        return new Response(new Uint8Array(payload.bytes), {
          status: 200,
          headers: {
            'Content-Type': payload.contentType,
            'Cache-Control': 'public, max-age=3600',
            ...API_CORS_HEADERS,
          },
        });
      }
    }

    // 7. Admin Auth & Session Routes (Database-backed salted PBKDF2 + hashed sessions)
    if (pathname === '/api/admin/auth-status' && request.method === 'GET') {
      const configured = await isAdminPasswordConfigured(db);
      return jsonResponse({ configured }, 200);
    }

    if (pathname === '/api/admin/setup-password' && request.method === 'POST') {
      let body: { password?: unknown };
      try {
        body = (await request.json()) as { password?: unknown };
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body' }, 400);
      }
      const result = await setupInitialAdminPassword(db, body?.password);
      if (result.ok === false) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse({ sessionToken: result.sessionToken, expiresAt: result.expiresAt }, 201);
    }

    if (pathname === '/api/admin/login' && request.method === 'POST') {
      let body: { password?: unknown };
      try {
        body = (await request.json()) as { password?: unknown };
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body' }, 400);
      }
      const result = await loginWithAdminPassword(db, body?.password);
      if (result.ok === false) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse({ sessionToken: result.sessionToken, expiresAt: result.expiresAt }, 200);
    }

    if (pathname === '/api/admin/logout' && request.method === 'POST') {
      await logoutAdminSession(db, request.headers);
      return jsonResponse({ ok: true }, 200);
    }

    if (pathname === '/api/admin/change-password' && request.method === 'POST') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      let body: { currentPassword?: unknown; newPassword?: unknown };
      try {
        body = (await request.json()) as { currentPassword?: unknown; newPassword?: unknown };
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body' }, 400);
      }
      const result = await changeAdminPassword(
        db,
        body?.currentPassword,
        body?.newPassword,
        extractSessionToken(request.headers)
      );
      if (result.ok === false) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse({ ok: true }, 200);
    }

    // 8. Admin Banner Management Routes (Protected by DB Session or ADMIN_SYNC_TOKEN)
    if (pathname === '/api/admin/verify' && request.method === 'POST') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      return jsonResponse({ ok: true }, 200);
    }

    if (pathname === '/api/admin/banners' && request.method === 'GET') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const items = await listAdminBanners(db);
      return jsonResponse({ items }, 200);
    }

    if (pathname === '/api/admin/banners' && request.method === 'POST') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      let body: BannerMutationInput;
      try {
        body = (await request.json()) as BannerMutationInput;
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body' }, 400);
      }
      const result = await createAdminBanner(db, body);
      if (!result.ok) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse({ item: result.item }, 201);
    }

    if (pathname === '/api/admin/banners/reorder' && request.method === 'POST') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      let body: { ids?: unknown };
      try {
        body = (await request.json()) as { ids?: unknown };
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body' }, 400);
      }
      if (!Array.isArray(body?.ids)) {
        return jsonResponse({ error: 'ids array is required' }, 400);
      }
      const items = await reorderAdminBanners(
        db,
        body.ids.filter((v): v is string => typeof v === 'string')
      );
      return jsonResponse({ items }, 200);
    }

    const adminBannerMatch = pathname.match(/^\/api\/admin\/banners\/([^/]+)$/);
    if (adminBannerMatch) {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const bannerId = decodeURIComponent(adminBannerMatch[1]);

      if (request.method === 'PUT') {
        let body: BannerMutationInput;
        try {
          body = (await request.json()) as BannerMutationInput;
        } catch {
          return jsonResponse({ error: 'Invalid JSON request body' }, 400);
        }
        const result = await updateAdminBanner(db, bannerId, body);
        if (!result.ok) {
          return jsonResponse({ error: result.error }, result.status);
        }
        return jsonResponse({ item: result.item }, 200);
      }

      if (request.method === 'DELETE') {
        const deleted = await deleteAdminBanner(db, bannerId);
        if (!deleted) {
          return jsonResponse({ error: 'Banner not found' }, 404);
        }
        return jsonResponse({ ok: true }, 200);
      }
    }

    // 8.5. Admin Site Settings & Manual Sync Routes (Protected)
    if (pathname === '/api/admin/settings') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }

      if (request.method === 'GET') {
        const settings = await getPublicSiteSettings(db);
        return jsonResponse({ settings }, 200);
      }

      if (request.method === 'PUT') {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: 'Invalid JSON request body' }, 400);
        }
        const result = await validateAndUpdateSiteSettings(db, body);
        if (result.ok === false) {
          return jsonResponse({ error: result.error }, result.status);
        }
        return jsonResponse({ settings: result.settings }, 200);
      }
    }

    if (pathname === '/api/admin/sync-logs' && request.method === 'GET') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const logsData = await getAdminSyncLogs(db, 5);
      return jsonResponse(logsData, 200);
    }

    if (pathname === '/api/admin/sync-from-source' && request.method === 'POST') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }

      const sourceUrl = env.SOURCE_CATALOG_URL?.trim();
      if (!sourceUrl) {
        return jsonResponse(
          {
            error:
              'نشانی کاتالوگ سایت اول (SOURCE_CATALOG_URL) در تنظیمات سرور تعریف نشده است.',
          },
          400
        );
      }

      let overrideMode: 'merge' | 'replace' | undefined;
      const modeParam = url.searchParams.get('mode');
      if (modeParam === 'replace' || modeParam === 'merge') {
        overrideMode = modeParam;
      } else {
        const contentType = request.headers.get('Content-Type') ?? '';
        if (contentType.includes('application/json')) {
          try {
            const text = await request.text();
            if (text.trim()) {
              const parsedBody = JSON.parse(text) as { mode?: unknown };
              if (parsedBody?.mode === 'replace' || parsedBody?.mode === 'merge') {
                overrideMode = parsedBody.mode;
              }
            }
          } catch {
            return jsonResponse({ error: 'Invalid JSON request body' }, 400);
          }
        }
      }

      try {
        const payloadToSync = await fetchCatalogFromSourceUrl(sourceUrl, env.SOURCE_CATALOG_TOKEN);
        const report = await runCatalogSync(db, payloadToSync, overrideMode);
        return jsonResponse(report, 200);
      } catch (syncErr) {
        const safeMsg =
          syncErr instanceof Error
            ? syncErr.message.replace(/https?:\/\/\S+/gi, '[source]')
            : 'خطا در همگام‌سازی با سایت اول';
        await recordSyncErrorLog(db, safeMsg).catch(() => {});
        return jsonResponse({ error: safeMsg }, 502);
      }
    }

    // 9. Admin Product, SEO, Gallery & Digikala Enrichment Routes (Protected)
    if (pathname === '/api/admin/products' && request.method === 'GET') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const q = (url.searchParams.get('q') ?? '').trim();
      const rawFilter = (url.searchParams.get('filter') ?? 'all').trim();
      const filter: AdminProductFilter =
        rawFilter === 'featured' ||
        rawFilter === 'no_gallery' ||
        rawFilter === 'no_seo' ||
        rawFilter === 'hidden'
          ? rawFilter
          : 'all';
      const result = await listAdminProducts(db, { q, filter });
      return jsonResponse(result, 200);
    }

    const fetchDigikalaMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/fetch-digikala$/);
    if (fetchDigikalaMatch && request.method === 'POST') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const productId = decodeURIComponent(fetchDigikalaMatch[1]);
      let body: {
        overwriteBrand?: unknown;
        overwriteDescription?: unknown;
        overwriteSpecs?: unknown;
      } = {};
      const contentType = request.headers.get('Content-Type') ?? '';
      if (contentType.includes('application/json')) {
        try {
          const text = await request.text();
          if (text.trim()) {
            body = JSON.parse(text) as typeof body;
          }
        } catch {
          return jsonResponse({ error: 'Invalid JSON request body' }, 400);
        }
      }
      const result = await fetchAndEnrichFromDigikala(db, productId, {
        overwriteBrand: body?.overwriteBrand === true,
        overwriteDescription: body?.overwriteDescription === true,
        overwriteSpecs: body?.overwriteSpecs === false ? false : true,
      });
      if (result.ok === false) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse(result, 200);
    }

    const uploadProdImgMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/upload-image$/);
    if (uploadProdImgMatch && request.method === 'POST') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const productId = decodeURIComponent(uploadProdImgMatch[1]);
      const contentType = (request.headers.get('Content-Type') ?? '').toLowerCase();

      if (contentType.includes('multipart/form-data')) {
        try {
          const form = await request.formData();
          const fileEntry = form.get('file');
          if (!fileEntry || typeof fileEntry === 'string') {
            return jsonResponse({ error: 'فایل تصویر ارسال نشده است.' }, 400);
          }
          const buf = new Uint8Array(await fileEntry.arrayBuffer());
          const altText = form.get('altText');
          const setAsPrimary = form.get('setAsPrimary') === 'true' || form.get('setAsPrimary') === '1';
          const result = await uploadProductImage(db, productId, {
            bytes: buf,
            mimeType: fileEntry.type,
            altText: typeof altText === 'string' ? altText : '',
            setAsPrimary,
          });
          if (result.ok === false) {
            return jsonResponse({ error: result.error }, result.status);
          }
          return jsonResponse(result, 201);
        } catch {
          return jsonResponse({ error: 'خطا در پردازش فرم آپلود تصویر.' }, 400);
        }
      }

      let body: {
        dataUrl?: unknown;
        dataBase64?: unknown;
        mimeType?: unknown;
        altText?: unknown;
        setAsPrimary?: unknown;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body' }, 400);
      }
      const result = await uploadProductImage(db, productId, body ?? {});
      if (result.ok === false) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse(result, 201);
    }

    const deleteProdImgMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/images\/([^/]+)$/);
    if (deleteProdImgMatch && request.method === 'DELETE') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const productId = decodeURIComponent(deleteProdImgMatch[1]);
      const imageId = decodeURIComponent(deleteProdImgMatch[2]);
      const result = await deleteProductImage(db, productId, imageId);
      if (result.ok === false) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse(result, 200);
    }

    const prodFlagsMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/flags$/);
    if (prodFlagsMatch && request.method === 'PATCH') {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const productId = decodeURIComponent(prodFlagsMatch[1]);
      let body: { is_featured?: unknown; is_visible?: unknown };
      try {
        body = (await request.json()) as { is_featured?: unknown; is_visible?: unknown };
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body' }, 400);
      }
      const result = await updateAdminProductFlags(db, productId, body ?? {});
      if (result.ok === false) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse({ item: result.item }, 200);
    }

    const adminProductMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)$/);
    if (adminProductMatch) {
      const authResult = await verifyAdminAccess(request.headers, db, env.ADMIN_SYNC_TOKEN);
      if (authResult.authorized === false) {
        return jsonResponse({ error: authResult.error }, authResult.status);
      }
      const productId = decodeURIComponent(adminProductMatch[1]);

      if (request.method === 'GET') {
        const detail = await getAdminProductDetail(db, productId);
        if (!detail) {
          return jsonResponse({ error: 'Product not found' }, 404);
        }
        return jsonResponse(detail, 200);
      }

      if (request.method === 'PATCH' || request.method === 'PUT') {
        let body: AdminProductUpdateInput;
        try {
          body = (await request.json()) as AdminProductUpdateInput;
        } catch {
          return jsonResponse({ error: 'Invalid JSON request body' }, 400);
        }
        const result = await updateAdminProduct(db, productId, body ?? {});
        if (result.ok === false) {
          return jsonResponse({ error: result.error }, result.status);
        }
        return jsonResponse({ item: result.item }, 200);
      }
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Internal server error';
    return jsonResponse({ error: message }, 500);
  }
}
