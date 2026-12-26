import type { BookmarkPlatform } from '../completeness.js';
import type { PlatformExtractorAdapter } from '../extractor.js';
import { githubPlatformAdapter } from './github.js';
import { instagramPlatformAdapter } from './instagram.js';
import { mediumPlatformAdapter } from './medium.js';
import { xPlatformAdapter } from './x.js';
import {
  createYouTubePlatformAdapter,
  type YouTubeAdapterOptions,
} from './youtube.js';

export interface DefaultPlatformAdaptersOptions {
  readonly onYtDlpResult?: YouTubeAdapterOptions['onYtDlpResult'];
}

export function createDefaultPlatformAdapters(
  options: DefaultPlatformAdaptersOptions = {},
): Partial<Record<BookmarkPlatform, PlatformExtractorAdapter>> {
  return {
    x: xPlatformAdapter,
    youtube: createYouTubePlatformAdapter({ onYtDlpResult: options.onYtDlpResult }),
    medium: mediumPlatformAdapter,
    instagram: instagramPlatformAdapter,
    github: githubPlatformAdapter,
  };
}
