import { describe, expect, it, vi } from 'vitest';
import { VisualDirectorError } from '../src/domain/types.js';
import type { ProjectAdapter } from '../src/domain/types.js';
import type { ProjectRegistry } from '../src/projects/registry.js';
import { withProjectAdapter } from '../src/projects/project-resolver.js';

describe('request-scoped project resolver', () => {
  it.each(['PROJECT_CONFIG_MISSING', 'PROJECT_NOT_FOUND'])('does not fall back on adapter operation error %s', async (code) => {
    const error = new VisualDirectorError(code, 'operation failed');
    const adapter: ProjectAdapter = {
      projectId: 'example',
      prepare: vi.fn().mockRejectedValue(error),
      getVisualOverview: vi.fn().mockRejectedValue(error),
    };
    const registry: ProjectRegistry = {
      resolve: vi.fn().mockReturnValue(adapter),
      configureProject: vi.fn(),
      adoptAnchor: vi.fn(),
    };
    const operation = vi.fn().mockRejectedValue(error);
    await expect(withProjectAdapter('example', undefined, {
      projectCatalogPath: 'nonexistent-catalog-for-regression.json',
    }, registry, operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
