import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createVisualDirectorCore } from '../src/core/visual-director.js';

const previous = {
  token: process.env.VISUAL_DIRECTOR_GITHUB_TOKEN,
  repo: process.env.VISUAL_DIRECTOR_BOTTOM_OF_THIRST_GITHUB_REPO,
  ref: process.env.VISUAL_DIRECTOR_BOTTOM_OF_THIRST_GITHUB_REF,
  hostedReadOnly: process.env.VISUAL_DIRECTOR_HOSTED_READ_ONLY,
  local: process.env.BOTTOM_OF_THIRST_REPO_PATH,
};

beforeEach(() => {
  process.env.VISUAL_DIRECTOR_GITHUB_TOKEN = 'test-token';
  process.env.VISUAL_DIRECTOR_BOTTOM_OF_THIRST_GITHUB_REPO = 'ryohryp/---The-Bottom-of-Thirst';
  process.env.VISUAL_DIRECTOR_BOTTOM_OF_THIRST_GITHUB_REF = 'main';
  process.env.VISUAL_DIRECTOR_HOSTED_READ_ONLY = '1';
  delete process.env.BOTTOM_OF_THIRST_REPO_PATH;
});

afterEach(() => {
  restore('VISUAL_DIRECTOR_GITHUB_TOKEN', previous.token);
  restore('VISUAL_DIRECTOR_BOTTOM_OF_THIRST_GITHUB_REPO', previous.repo);
  restore('VISUAL_DIRECTOR_BOTTOM_OF_THIRST_GITHUB_REF', previous.ref);
  restore('VISUAL_DIRECTOR_HOSTED_READ_ONLY', previous.hostedReadOnly);
  restore('BOTTOM_OF_THIRST_REPO_PATH', previous.local);
});

const textFiles: Record<string, string> = {
  '.visual-director/manifest.json': JSON.stringify({
    version: 1,
    project_id: 'bottom-of-thirst',
    documents: {
      globalStyle: 'docs/visual/GLOBAL_VISUAL_STYLE.md',
      characterCanon: 'docs/visual/CHARACTER_VISUAL_CANON.md',
      worldDirection: 'docs/WORLD_DIRECTION.md',
      assetManifest: 'docs/visual/assets/README.md',
      globalReference: 'docs/visual/assets/global_visual_style_reference.webp',
    },
    labels: {
      avoidBlockHeading: 'Fixed Avoid Block',
      allowedChangesHeading: '変更してよいもの',
      forbiddenChangesHeading: '変更してはいけないもの',
      commonRulesHeading: '共通ルール',
      acceptedConditionsHeading: '採用する視覚条件',
    },
    subjects: {
      kamino_kyosuke: {
        display_name: '神野 恭介',
        character_file: 'docs/characters/kyosuke.md',
        canon_heading: '神野 恭介',
      },
    },
  }),
  'docs/visual/GLOBAL_VISUAL_STYLE.md': `# Global Style\n\n## Global Visual Style Lock\n\n\`\`\`text\nGROUNDED SEMI-REALISTIC STYLE\n\`\`\`\n\n## Fixed Avoid Block\n\n\`\`\`text\nAVOID: photorealism, anime\n\`\`\`\n\n### 変更してよいもの\n- small expression\n\n### 変更してはいけないもの\n- face identity\n`,
  'docs/visual/CHARACTER_VISUAL_CANON.md': `# Canon\n\n## 共通ルール\n- Approved Anchorを不変の基準にする\n\n## 神野 恭介\n\n### Approved Visual Anchor\n- \`public/images/characters/kamino_kyosuke/v2/default.avif\`\n- \`public/images/characters/kamino_kyosuke/v2/default.webp\`\n\n### 採用する視覚条件\n- 24歳の日本人男性\n- 動画配信者\n- ジンバルを使う\n\n### Canonical state model\n- default is authoritative\n`,
  'docs/WORLD_DIRECTION.md': '# World\n\n- grounded and observational\n- ordinary light\n',
  'docs/characters/kyosuke.md': '# 神野 恭介\n\n- 24歳\n- 動画配信者\n- ジンバルを使う\n',
  'docs/visual/assets/README.md': '# Assets\n- global style reference\n',
};

const binaryFiles = new Set([
  'docs/visual/assets/global_visual_style_reference.webp',
  'public/images/characters/kamino_kyosuke/v2/default.avif',
  'public/images/characters/kamino_kyosuke/v2/default.webp',
]);

describe('hosted Visual Director Core', () => {
  it('prepares Kamino from GitHub without local repository binding', async () => {
    const core = createVisualDirectorCore({ fetchImpl: githubFixtureFetch });
    const result = await core.prepareGeneration({
      project_id: 'bottom-of-thirst',
      asset_type: 'character_visual_anchor',
      subject_ids: ['kamino_kyosuke'],
      request_text: 'Approved Visual Anchorを正本としてGeneration Packageを取得する',
    });

    expect(result.repository_snapshot).toEqual({
      version: 1,
      repository: 'ryohryp/---The-Bottom-of-Thirst',
      commit_sha: 'a'.repeat(40),
    });
    expect(result.reference_assets).toContainEqual({
      role: 'subject_anchor',
      subject_id: 'kamino_kyosuke',
      path: 'public/images/characters/kamino_kyosuke/v2/default.avif',
      sha256: createHash('sha256').update(Buffer.from([0])).digest('hex'),
    });
    expect(result.reference_assets.every((asset) => /^[a-f0-9]{64}$/.test(asset.sha256 ?? ''))).toBe(true);
    expect(result.policy.must_use_approved_anchor).toBe(true);
    expect(result.prompt_package.subject_lock.join('\n')).toContain('default.avif');
  });

  it('authorizes explicit targets independently of catalog and rejects other refs before fetching', async () => {
    const previous = process.env.VISUAL_DIRECTOR_REPOSITORY_ALLOWLIST;
    const target = { owner: 'example', name: 'independent', ref: 'main' };
    process.env.VISUAL_DIRECTOR_REPOSITORY_ALLOWLIST = JSON.stringify([{ project_id: 'bottom-of-thirst', ...target }]);
    let calls = 0;
    try {
      const core = createVisualDirectorCore({
        projectCatalogPath: 'nonexistent-catalog.json',
        fetchImpl: async (input, init) => { calls++; return githubFixtureFetch(input, init); },
      });
      const request = { project_id: 'bottom-of-thirst', asset_type: 'character_visual_anchor', subject_ids: ['kamino_kyosuke'], request_text: 'prepare' };
      await expect(core.prepareGeneration({ ...request, repository_target: { ...target, ref: 'other' } })).rejects.toMatchObject({ code: 'REPOSITORY_ACCESS_DENIED' });
      expect(calls).toBe(0);
      await expect(core.prepareGeneration({ ...request, repository_target: target, scene_context: { repository_path: '/tmp' } })).rejects.toMatchObject({ code: 'PROJECT_CONFIG_INVALID' });
      expect(calls).toBe(0);
      const result = await core.prepareGeneration({ ...request, repository_target: target });
      expect(result.repository_snapshot).toMatchObject({ repository: 'example/independent', commit_sha: 'a'.repeat(40) });
      expect(result.reference_assets.every((asset) => /^[a-f0-9]{64}$/.test(asset.sha256 ?? ''))).toBe(true);
    } finally { restore('VISUAL_DIRECTOR_REPOSITORY_ALLOWLIST', previous); }
  });

  it('fails closed before reading Canon when revision resolution fails', async () => {
    const calls: string[] = [];
    const core = createVisualDirectorCore({ fetchImpl: async (input) => {
      calls.push(String(input));
      return new Response('{}', { status: 404 });
    } });
    await expect(core.prepareGeneration({
      project_id: 'bottom-of-thirst',
      asset_type: 'character_visual_anchor',
      subject_ids: ['kamino_kyosuke'],
      request_text: 'prepare',
    })).rejects.toMatchObject({ code: 'GITHUB_REPOSITORY_UNAVAILABLE' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('/commits/main');
  });

  it('fails closed when raw reference bytes are missing or empty', async () => {
    for (const status of [404, 200]) {
      const core = createVisualDirectorCore({ fetchImpl: async (input, init) => {
        if (new Headers(init?.headers).get('accept') === 'application/vnd.github.raw+json') {
          return new Response(null, { status });
        }
        return githubFixtureFetch(input, init);
      } });
      await expect(core.prepareGeneration({
        project_id: 'bottom-of-thirst',
        asset_type: 'character_visual_anchor',
        subject_ids: ['kamino_kyosuke'],
        request_text: 'prepare',
      })).rejects.toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    }
  });

  it('keeps adopt_anchor disabled when hosted read-only mode is configured', async () => {
    const core = createVisualDirectorCore({ fetchImpl: githubFixtureFetch });
    await expect(core.adoptAnchor({
      project_id: 'bottom-of-thirst',
      subject_id: 'kamino_kyosuke',
      candidate_path: 'candidate.png',
      approval: 'approve',
    })).rejects.toMatchObject({ code: 'HOSTED_WRITE_DISABLED' });
  });
});

async function githubFixtureFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/commits/main')) {
    return new Response(JSON.stringify({ sha: 'a'.repeat(40) }));
  }
  expect(url.searchParams.get('ref')).toBe('a'.repeat(40));
  const marker = '/contents/';
  const index = url.pathname.indexOf(marker);
  const relativePath = index >= 0 ? url.pathname.slice(index + marker.length).split('/').map(decodeURIComponent).join('/') : '';
  if (relativePath in textFiles) {
    return new Response(JSON.stringify({
      type: 'file',
      encoding: 'base64',
      content: Buffer.from(textFiles[relativePath] as string).toString('base64'),
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (binaryFiles.has(relativePath)) {
    if (new Headers(init?.headers).get('accept') === 'application/vnd.github.raw+json') {
      return new Response(Buffer.from([0]));
    }
    return new Response(JSON.stringify({ type: 'file', encoding: 'base64', content: 'AA==' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return new Response('{}', { status: 404 });
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
