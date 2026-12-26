import { Hono } from 'hono';
import type { BookmarkRepository } from './repository.js';

export interface BookmarkRouterOptions {
  readonly repository: BookmarkRepository;
}

export function createBookmarkRouter(options: BookmarkRouterOptions): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;

    const result = options.repository.listBookmarks({ limit });
    return c.json(result, 200);
  });

  router.get('/:id', (c) => {
    const rawId = c.req.param('id');
    if (!/^\d+$/.test(rawId)) {
      return c.json({ error: 'invalid_id' }, 400);
    }
    const bookmark = options.repository.getBookmarkById(Number(rawId));
    if (!bookmark) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ bookmark }, 200);
  });

  return router;
}
