import { VisualDirectorError } from '../domain/types.js';
import type { GitHubRepositoryTarget, ProjectAdapter, RepositorySnapshot } from '../domain/types.js';
import { createCatalogProjectAdapter, createCatalogRepositorySource, resolveProjectCatalog as resolveRuntimeProjectCatalog } from './catalog-runtime.js';
import type { CatalogRuntimeOptions } from './catalog-runtime.js';
import { CanonProjectAdapter } from './canon/adapter.js';
import { loadRepositoryCanonDefinition } from './canon/repository-manifest.js';
import { createProjectRegistry } from './registry.js';
import type { ProjectRegistry, ProjectRegistryOptions } from './registry.js';
import { GitHubRepositorySource, LocalRepositorySource } from './repository-source.js';

type ProjectResolverOptions = ProjectRegistryOptions & CatalogRuntimeOptions;

export async function withProjectAdapter<T>(
  projectId: string,
  repositoryPath: string | undefined,
  options: ProjectResolverOptions,
  registry: ProjectRegistry,
  operation: (adapter: ProjectAdapter, snapshot?: RepositorySnapshot, source?: GitHubRepositorySource) => Promise<T>,
  pinRevision = false,
  target?: GitHubRepositoryTarget,
): Promise<T> {
  if (target !== undefined) {
    if (repositoryPath) throw new VisualDirectorError('PROJECT_CONFIG_INVALID', 'Repository targets are mutually exclusive.');
    const { adapter, snapshot, source } = await authorizedGitHubTarget(projectId, target, options);
    return operation(adapter, snapshot, source);
  }
  if (repositoryPath) {
    return operation(await requestScopedRepositoryAdapter(projectId, repositoryPath, options));
  }

  let adapter: ProjectAdapter;
  try {
    adapter = registry.resolve(projectId);
  } catch (error) {
    if (!(error instanceof VisualDirectorError)
      || (error.code !== 'PROJECT_CONFIG_MISSING' && error.code !== 'PROJECT_NOT_FOUND')) throw error;
    const { adapter, snapshot, source } = await catalogAdapterForProject(projectId, options, pinRevision);
    return operation(adapter, snapshot, source);
  }
  return operation(adapter);
}

export async function requestScopedRepositoryAdapter(
  projectId: string,
  repositoryPath: string,
  options: ProjectResolverOptions,
): Promise<ProjectAdapter> {
  const source = new LocalRepositorySource(repositoryPath);
  try {
    const definition = await loadRepositoryCanonDefinition(source);
    if (definition.projectId !== projectId.trim()) {
      throw new VisualDirectorError('PROJECT_MANIFEST_INVALID', 'Project manifest project_id does not match requested project_id.', {
        requested_project_id: projectId,
        manifest_project_id: definition.projectId,
      });
    }
    return new CanonProjectAdapter(definition, { source });
  } catch (error) {
    if (!(error instanceof VisualDirectorError)
      || error.code !== 'CANON_READ_FAILED'
      || error.details?.path !== '.visual-director/manifest.json') throw error;

    const compatibilityRegistry = createProjectRegistry(options);
    await compatibilityRegistry.configureProject(projectId, repositoryPath);
    return compatibilityRegistry.resolve(projectId);
  }
}

async function catalogAdapterForProject(projectId: string, options: ProjectResolverOptions, pinRevision: boolean) {
  const entry = resolveRuntimeProjectCatalog(options).resolve(projectId);
  const source = createCatalogRepositorySource(entry, options);
  const pinned = pinRevision && source instanceof GitHubRepositorySource ? await source.pinRevision() : source;
  const commitSha = pinned instanceof GitHubRepositorySource ? pinned.commitSha : undefined;
  const snapshot: RepositorySnapshot | undefined = pinRevision && commitSha ? {
    version: 1,
    repository: `${entry.repository.owner}/${entry.repository.name}`,
    commit_sha: commitSha,
  } : undefined;
  return { adapter: await createCatalogProjectAdapter(entry, pinned), snapshot, source: pinned instanceof GitHubRepositorySource ? pinned : undefined };
}


async function authorizedGitHubTarget(projectId: string, target: GitHubRepositoryTarget, options: ProjectResolverOptions) {
  if (!target || typeof target.owner !== 'string' || typeof target.name !== 'string' || typeof target.ref !== 'string'
    || !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(target.owner)
    || !/^[a-zA-Z0-9_.-]+$/.test(target.name) || target.name === '.' || target.name === '..'
    || !target.ref.trim()) {
    throw new VisualDirectorError('PROJECT_CONFIG_INVALID', 'Invalid GitHub repository target.');
  }
  let policy: unknown;
  try { policy = JSON.parse(process.env.VISUAL_DIRECTOR_REPOSITORY_ALLOWLIST ?? '[]'); }
  catch { throw new VisualDirectorError('PROJECT_CONFIG_INVALID', 'Repository access policy is invalid.'); }
  if (!Array.isArray(policy) || !policy.some((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return false;
    const rule = entry as Record<string, unknown>;
    return rule.project_id === projectId && rule.owner === target.owner && rule.name === target.name && rule.ref === target.ref;
  })) throw new VisualDirectorError('REPOSITORY_ACCESS_DENIED', 'Repository target is not authorized.');
  const token = process.env.VISUAL_DIRECTOR_GITHUB_TOKEN?.trim();
  if (!token) throw new VisualDirectorError('PROJECT_CONFIG_MISSING', 'GitHub repository credentials are missing.');
  const source = await new GitHubRepositorySource({ owner: target.owner, repo: target.name, ref: target.ref, token, fetchImpl: options.fetchImpl }).pinRevision();
  const commitSha = source.commitSha;
  if (!commitSha) throw new VisualDirectorError('GITHUB_REPOSITORY_UNAVAILABLE', 'Repository revision could not be pinned.');
  const definition = await loadRepositoryCanonDefinition(source);
  if (definition.projectId !== projectId) throw new VisualDirectorError('PROJECT_MANIFEST_INVALID', 'Manifest project_id does not match requested project.');
  const snapshot: RepositorySnapshot = { version: 1, repository: `${target.owner}/${target.name}`, commit_sha: commitSha };
  return { adapter: new CanonProjectAdapter(definition, { source }), snapshot, source };
}
