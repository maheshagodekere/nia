import { Hono } from 'hono';
import type { Capability } from '../../shell/capability.js';

export function createBookmarkCapability(): Capability {
  const router = new Hono();

  return {
    metadata: {
      id: 'bookmarks',
      name: 'Bookmarks',
      description: 'Capture URLs into concise summaries and normalized Tags for recall.',
      routePath: '/bookmarks',
    },
    telegram: {
      commands: [
        { command: 'tags', description: 'Browse saved Tags' },
        { command: 'tag', description: 'List Bookmarks for a Tag' },
        { command: 'recent', description: 'Show recent Bookmarks' },
        { command: 'find', description: 'Search saved Bookmarks' },
      ],
      callbackPrefix: 'bm:',
      match: () => false,
    },
    router,
  };
}
