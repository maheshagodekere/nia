import type { BookmarkPlatform } from '../completeness.js';
import type { PlatformExtractorAdapter } from '../extractor.js';
import { githubPlatformAdapter } from './github.js';
import { instagramPlatformAdapter } from './instagram.js';
import { mediumPlatformAdapter } from './medium.js';
import { xPlatformAdapter } from './x.js';
import { createYouTubePlatformAdapter } from './youtube.js';

export function createDefaultPlatformAdapters(): Partial<
  Record<BookmarkPlatform, PlatformExtractorAdapter>
> {
  return {
    x: xPlatformAdapter,
    youtube: createYouTubePlatformAdapter(),
    medium: mediumPlatformAdapter,
    instagram: instagramPlatformAdapter,
    github: githubPlatformAdapter,
  };
}
