import {
  capExtractedText,
  type ExtractedContent,
  type PlatformExtractorAdapter,
} from '../extractor.js';

interface GitHubRepoApiResponse {
  readonly full_name?: string;
  readonly description?: string | null;
  readonly stargazers_count?: number;
  readonly forks_count?: number;
  readonly language?: string | null;
  readonly topics?: readonly string[];
  readonly homepage?: string | null;
  readonly created_at?: string;
  readonly owner?: { readonly login?: string };
}

/**
 * Stage 1 GitHub repository root adapter (ADR-0002):
 * Public GitHub REST API (repo metadata + raw README) -> returns null on API failure so
 * the waterfall falls through to Stage 2 HTTP + defuddle/node -> Stage 4 floor.
 */
export const githubPlatformAdapter: PlatformExtractorAdapter = async (
  ctx,
): Promise<ExtractedContent | null> => {
  const parsed = new URL(ctx.canonicalUrl);
  const segs = parsed.pathname.split('/').filter(Boolean);
  const owner = segs[0];
  const repo = segs[1];
  if (!owner || !repo) return null;

  const [repoRes, readmeRes] = await Promise.all([
    ctx.safeFetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        allowJson: true,
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    ),
    ctx.safeFetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`,
      {
        allowJson: true,
        headers: {
          Accept: 'application/vnd.github.raw+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    ),
  ]);

  if (!repoRes.ok) {
    // Fall through to Stage 2 HTTP + defuddle/node -> Stage 4 floor
    return null;
  }

  try {
    const meta = JSON.parse(repoRes.body) as GitHubRepoApiResponse;
    const fullName = meta.full_name?.trim() || `${owner}/${repo}`;
    const readme = readmeRes.ok ? readmeRes.body.trim() : '';

    const sections: string[] = [`Repository: ${fullName}`];
    if (meta.description?.trim()) {
      sections.push(`Description: ${meta.description.trim()}`);
    }
    sections.push(
      `Stars: ${meta.stargazers_count ?? 0} | Forks: ${meta.forks_count ?? 0} | Language: ${meta.language ?? 'n/a'}`,
    );
    if (meta.topics && meta.topics.length > 0) {
      sections.push(`Topics: ${meta.topics.join(', ')}`);
    }
    if (meta.homepage?.trim()) {
      sections.push(`Homepage: ${meta.homepage.trim()}`);
    }
    if (readme) {
      sections.push('', '--- README ---', readme);
    }

    const publishedAt = meta.created_at ? Date.parse(meta.created_at) : Number.NaN;

    return {
      rawUrl: ctx.rawUrl,
      canonicalUrl: ctx.canonicalUrl,
      resolvedUrl: null,
      resolvedCanonicalUrl: null,
      domain: ctx.domain,
      platform: 'github',
      title: meta.description?.trim() ? `${fullName}: ${meta.description.trim()}` : fullName,
      description: meta.description?.trim() || null,
      author: meta.owner?.login?.trim() || owner,
      publishedAt: Number.isNaN(publishedAt) ? null : publishedAt,
      extractedText: capExtractedText(sections.join('\n')),
      userNote: ctx.userNote,
      completeness: 'full',
      completenessReason: null,
      extractorUsed: 'stage1:github:rest-api',
    };
  } catch {
    return null;
  }
};
