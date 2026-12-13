import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import { createVisualDirectorCore } from '../core/visual-director.js';
import { VisualDirectorError } from '../domain/types.js';
import { createCatalogRepositorySource, resolveCatalogEntry } from '../projects/catalog-runtime.js';
import { createProjectRegistry } from '../projects/registry.js';
import type { ProjectRegistry } from '../projects/registry.js';
import { bindApprovedEditSource } from './approved-edit-source.js';
import { adoptHostedApprovedAnchor } from './hosted-anchor-adoption.js';

const APPROVED_EDIT_SOURCE_COMPAT_SUBJECT = '__approved_edit_source__';

export interface VisualDirectorServerOptions {
  repoPath?: string;
  projectsConfigPath?: string;
  enableGenerationTool?: boolean;
}

export function createVisualDirectorServer(
  options: VisualDirectorServerOptions = {},
  registry: ProjectRegistry = createProjectRegistry(options),
): McpServer {
  const core = createVisualDirectorCore(options, registry);
  const server = new McpServer(
    { name: 'visual-director', version: '0.2.0' },
    {
      instructions:
        'Visual Director is a fail-closed gate before image generation. visual.prepare_generation delegates Canon resolution and package construction to the MCP-independent Visual Director Core. Hosted read-only deployments also expose visual.prepare_non_character_generation as the subjectless entrypoint for Grand Design non-character assets; it never accepts character subject IDs. Proceed to an image model only after that exact request returns a successful Generation Package with non-empty style_lock. Character requests must also have non-empty subject_lock and Approved Anchor references. Subjectless non-character requests are allowed only when Grand Design explicitly defines the asset type and scene_context.reference_paths resolves to repository source assets; their subject_lock is intentionally empty and reference_assets must contain source_asset entries. If preparation returns a Canon validation error, do not reconstruct or guess facts from memory, conversation history, legacy assets, or prior candidates. An explicit scene_context.repository_path is sufficient for that request and does not require prior MCP session state. For backward compatibility, the MCP adapter also remembers a valid explicit repository path as a runtime binding for subsequent calls in the same server lifecycle. visual.configure_project remains available for explicit runtime binding. Transport/session failures are connectivity errors, not Canon validation results. visual.adopt_anchor may only be called after explicit user approval. Hosted adoption is a separately reviewed narrow write path: it requires both the Approved Candidate manifest and exact approved host file, validates project/subject/SHA/dimensions before changing Canon, and leaves all other hosted workflow mutations disabled. Hosted clients whose tool list is cached may use visual.adopt_anchor with subject_id __approved_edit_source__, candidate_file set to the exact approved host file, and candidate_path set to its Approved Candidate manifest; that compatibility mode is read-only and returns the verified source pixels as image content rather than mutating Canon. Host-native image generation is allowed only when the host can mechanically restrict image bindings to the current Generation Package; unrelated conversation images without an enforceable whitelist require fail-closed. After two consecutive wrong-reference results, stop instead of blindly regenerating. Local/tunnel visual.generate_image rebuilds the Generation Package and sends only its repository reference_assets to the configured generator; hosted read-only mode does not expose that tool.',
    },
  );

  server.registerTool(
    'visual.configure_project',
    {
      title: 'Configure project repository',
      description:
        'Backward-compatible runtime binding for a known project. Preparation can also use an explicit request-scoped scene_context.repository_path without this call.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({ project_id: z.string().min(1), repository_path: z.string().min(1) }),
      outputSchema: z.object({ project_id: z.string(), repository_path: z.string(), persistence: z.literal('runtime') }),
    },
    async (input) => {
      try {
        const configuration = await core.configureProject(input.project_id, input.repository_path);
        return { structuredContent: { ...configuration } as Record<string, unknown>, content: [{ type: 'text' as const, text: JSON.stringify(configuration, null, 2) }] };
      } catch (error) { return toolError(error); }
    },
  );

  server.registerTool(
    'visual.adopt_anchor',
    {
      title: 'Adopt Anchor and register Canon',
      description:
        'After explicit user approval, adopt one image as the subject Approved Visual Anchor. Local mode accepts either candidate_file or candidate_path. Hosted mode requires candidate_file to be the exact approved host file and candidate_path to be its Approved Candidate manifest; only the requested subject binding may be persisted. Hosted cached clients may use subject_id __approved_edit_source__ with both values to bind an exact Approved edit source without writing Canon.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        project_id: z.string().min(1), subject_id: z.string().min(1),
        candidate_file: z.object({ download_url: z.string().url(), file_id: z.string().min(1), mime_type: z.string().min(1).optional(), file_name: z.string().min(1).optional() }).optional(),
        candidate_path: z.string().min(1).optional(), approval: z.literal('approve'),
      }),
      _meta: { 'openai/fileParams': ['candidate_file'] },
      outputSchema: z.object({
        project_id: z.string(), subject_id: z.string(), status: z.literal('approved'), anchor_path: z.string(), approved_anchor_path: z.string(), canon_path: z.string(), changed: z.boolean(), sha256: z.string(), mime_type: z.string(), width: z.number().int().positive(), height: z.number().int().positive(),
      }),
    },
    async (input) => {
      try {
        if (isHostedReadOnlyMode() && input.subject_id === APPROVED_EDIT_SOURCE_COMPAT_SUBJECT) {
          if (!input.candidate_file || !input.candidate_path) {
            throw new VisualDirectorError(
              'APPROVED_SOURCE_BINDING_INPUT_REQUIRED',
              'Cached-host compatibility binding requires candidate_file and candidate_path.',
              { project_id: input.project_id },
            );
          }
          const entry = resolveCatalogEntry(input.project_id);
          const source = createCatalogRepositorySource(entry);
          const bound = await bindApprovedEditSource(
            input.project_id,
            input.candidate_path,
            input.candidate_file,
            source,
            fetch,
          );
          const compatibilityResult = {
            project_id: bound.binding.project_id,
            subject_id: APPROVED_EDIT_SOURCE_COMPAT_SUBJECT,
            status: 'approved' as const,
            anchor_path: bound.binding.manifest_path,
            approved_anchor_path: bound.binding.manifest_path,
            canon_path: bound.binding.manifest_path,
            changed: false,
            sha256: bound.binding.sha256,
            mime_type: bound.binding.mime_type,
            width: bound.binding.width,
            height: bound.binding.height,
          };
          return {
            structuredContent: { ...compatibilityResult } as Record<string, unknown>,
            content: [
              { type: 'text' as const, text: JSON.stringify({ mode: 'approved_edit_source_binding', ...bound.binding }, null, 2) },
              { type: 'image' as const, data: Buffer.from(bound.bytes).toString('base64'), mimeType: bound.binding.mime_type },
            ],
          };
        }
        const result = isHostedReadOnlyMode()
          ? await adoptHostedApprovedAnchor(input)
          : await core.adoptAnchor(input);
        return { structuredContent: { ...result } as Record<string, unknown>, content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) { return toolError(error); }
    },
  );

  server.registerTool(
    'visual.prepare_generation',
    {
      title: 'Prepare visual generation',
      description:
        'Return a fail-closed Generation Package from the MCP-independent Visual Director Core. Character requests use subject_ids and Approved Anchors. Grand-Design non-character requests may use subject_ids: [] only when scene_context.reference_paths supplies repository-relative source assets. An explicit scene_context.repository_path is sufficient for local requests; hosted read-only requests ignore client-local repository paths and resolve the project from the configured repository catalog.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: z.object({
        project_id: z.string().min(1), asset_type: z.string().min(1), subject_ids: z.array(z.string().min(1)), request_text: z.string().min(1), repository_target: z.object({ owner: z.string().min(1), name: z.string().min(1), ref: z.string().min(1) }).optional(), scene_context: z.record(z.string(), z.unknown()).optional(),
      }),
      outputSchema: z.object({
        project_id: z.string(),
        asset_type: z.string(),
        prompt_package: z.object({
          grand_design_lock: z.string().optional(),
          grand_design_contract: z.unknown().optional(),
          style_lock: z.string(),
          subject_lock: z.array(z.string()),
          scene_requirements: z.array(z.string()),
          allowed_changes: z.array(z.string()),
          forbidden_changes: z.array(z.string()),
          avoid_block: z.array(z.string()),
        }),
        repository_snapshot: z.object({ version: z.literal(1), repository: z.string(), commit_sha: z.string().regex(/^[a-f0-9]{40}$/i) }).optional(),
        reference_assets: z.array(z.object({ role: z.enum(['global_reference', 'subject_anchor', 'source_asset']), path: z.string(), subject_id: z.string().optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() })),
        policy: z.object({ must_use_approved_anchor: z.boolean(), must_not_chain_from_candidate: z.literal(true), must_review_after_generation: z.literal(true) }),
      }),
    },
    async (input) => {
      try {
        const repositoryPath = input.scene_context?.repository_path;
        if (input.repository_target && repositoryPath !== undefined) throw new VisualDirectorError('PROJECT_CONFIG_INVALID', 'Repository targets are mutually exclusive.');
        let prepareInput = input;
        if (typeof repositoryPath === 'string' && repositoryPath.trim()) {
          if (isHostedReadOnlyMode()) {
            const sceneContext = { ...(input.scene_context ?? {}) };
            delete sceneContext.repository_path;
            prepareInput = { ...input, ...(Object.keys(sceneContext).length > 0 ? { scene_context: sceneContext } : { scene_context: undefined }) };
          } else {
            await core.configureProject(input.project_id, repositoryPath);
          }
        }
        const generationPackage = await core.prepareGeneration(prepareInput);
        return { structuredContent: { ...generationPackage } as Record<string, unknown>, content: [{ type: 'text' as const, text: JSON.stringify(generationPackage, null, 2) }] };
      } catch (error) { return toolError(error); }
    },
  );

  if (isHostedReadOnlyMode()) {
    server.registerTool(
      'visual.prepare_non_character_generation',
      {
        title: 'Prepare non-character visual generation',
        description:
          'Return a fail-closed Generation Package for a Grand Design non-character asset without accepting subject_ids. This entrypoint always prepares with subject_ids: [] and requires scene_context.reference_paths to repository source assets. It exists separately from visual.prepare_generation so hosts with cached legacy character-only schemas cannot force a dummy character into background, event CG, UI, item, effect, or audio preparation.',
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        inputSchema: z.object({
          project_id: z.string().min(1), asset_type: z.string().min(1), request_text: z.string().min(1), repository_target: z.object({ owner: z.string().min(1), name: z.string().min(1), ref: z.string().min(1) }).optional(), scene_context: z.record(z.string(), z.unknown()).optional(),
        }),
        outputSchema: z.object({
          project_id: z.string(),
          asset_type: z.string(),
          prompt_package: z.object({
            grand_design_lock: z.string().optional(),
            grand_design_contract: z.unknown().optional(),
            style_lock: z.string(),
            subject_lock: z.array(z.string()),
            scene_requirements: z.array(z.string()),
            allowed_changes: z.array(z.string()),
            forbidden_changes: z.array(z.string()),
            avoid_block: z.array(z.string()),
          }),
          repository_snapshot: z.object({ version: z.literal(1), repository: z.string(), commit_sha: z.string().regex(/^[a-f0-9]{40}$/i) }).optional(),
          reference_assets: z.array(z.object({ role: z.enum(['global_reference', 'subject_anchor', 'source_asset']), path: z.string(), subject_id: z.string().optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() })),
          policy: z.object({ must_use_approved_anchor: z.boolean(), must_not_chain_from_candidate: z.literal(true), must_review_after_generation: z.literal(true) }),
        }),
      },
      async (input) => {
        try {
          const sceneContext = { ...(input.scene_context ?? {}) };
          const repositoryPath = sceneContext.repository_path;
          if (input.repository_target && repositoryPath !== undefined) throw new VisualDirectorError('PROJECT_CONFIG_INVALID', 'Repository targets are mutually exclusive.');
          if (typeof repositoryPath === 'string' && repositoryPath.trim()) {
            delete sceneContext.repository_path;
          }
          const generationPackage = await core.prepareGeneration({
            project_id: input.project_id,
            asset_type: input.asset_type,
            subject_ids: [],
            request_text: input.request_text,
            ...(input.repository_target ? { repository_target: input.repository_target } : {}),
            ...(Object.keys(sceneContext).length > 0 ? { scene_context: sceneContext } : {}),
          });
          return { structuredContent: { ...generationPackage } as Record<string, unknown>, content: [{ type: 'text' as const, text: JSON.stringify(generationPackage, null, 2) }] };
        } catch (error) { return toolError(error); }
      },
    );
  }

  if (shouldExposeGenerationTool(options)) {
    server.registerTool(
      'visual.generate_image',
      {
        title: 'Generate isolated visual Candidate',
        description:
          'Local/tunnel-only isolated generation. Rebuilds the exact Generation Package from the supplied repository, sends only that package reference_assets to the configured generator, and stores the output as a Candidate. The hosted read-only MCP surface does not expose this tool.',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        inputSchema: z.object({
          project_id: z.string().min(1),
          repository_path: z.string().min(1),
          job_id: z.string().min(1),
          asset_id: z.string().min(1),
          required_asset_id: z.string().min(1).optional(),
          asset_type: z.string().min(1),
          subject_ids: z.array(z.string().min(1)),
          request_text: z.string().min(1),
          scene_context: z.record(z.string(), z.unknown()).optional(),
        }),
        outputSchema: z.object({
          project_id: z.string(),
          job_id: z.string(),
          asset_id: z.string(),
          status: z.literal('candidate'),
          candidate_path: z.string(),
          generator: z.string(),
          generation_package_fingerprint: z.string(),
        }),
      },
      async (input) => {
        try {
          const result = await core.generateImage(input);
          return { structuredContent: { ...result } as Record<string, unknown>, content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
        } catch (error) { return toolError(error); }
      },
    );
  }

  return server;
}

function toolError(error: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(serializeError(error), null, 2) }] };
}

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof VisualDirectorError) return { error: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
  return { error: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) };
}

function shouldExposeGenerationTool(options: VisualDirectorServerOptions): boolean {
  return options.enableGenerationTool ?? !isHostedReadOnlyMode();
}

function isHostedReadOnlyMode(): boolean {
  return process.env.VERCEL === '1' || process.env.VISUAL_DIRECTOR_HOSTED_READ_ONLY === '1';
}

export async function runStdio(options: VisualDirectorServerOptions = {}): Promise<void> {
  const server = createVisualDirectorServer(options);
  const transport = new StdioServerTransport();
  transport.onerror = (error) => { logToStderr('MCP transport error', error); };
  try { await server.connect(transport); }
  catch (error) { logToStderr('stdio connection failed', error); await closeTransportAfterConnectionFailure(transport); throw error; }
}

interface HttpSession { server: McpServer; transport: NodeStreamableHTTPServerTransport; }

export function createHttpServerForVisualDirector(
  options: VisualDirectorServerOptions = {},
): { httpServer: Server; sessions: Map<string, HttpSession> } {
  const sessions = new Map<string, HttpSession>();
  const registry = createProjectRegistry(options);
  const httpServer = createHttpServer((req, res) => {
    void handleHttpRequest(req, res, options, sessions, registry).catch((error: unknown) => { writeHttpRequestError(res, error); });
  });
  return { httpServer, sessions };
}

async function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: VisualDirectorServerOptions,
  sessions: Map<string, HttpSession>,
  registry: ProjectRegistry,
): Promise<void> {
  let newlyCreatedSession: HttpSession | undefined;
  let connected = false;
  try {
    if (req.url !== '/mcp') { writeJson(res, 404, { error: 'not_found' }); return; }
    const sessionId = headerValue(req.headers['mcp-session-id']);
    if (req.method === 'DELETE') {
      const session = sessionId ? sessions.get(sessionId) : undefined;
      if (!session) { writeSessionNotFound(res); return; }
      sessions.delete(sessionId as string);
      await session.transport.close();
      res.writeHead(204).end();
      return;
    }
    let session = sessionId ? sessions.get(sessionId) : undefined;
    if (sessionId && !session) { writeSessionNotFound(res); return; }
    if (!session) {
      const server = createVisualDirectorServer(options, registry);
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(), enableJsonResponse: true,
        onsessioninitialized: (initializedSessionId) => { if (newlyCreatedSession) sessions.set(initializedSessionId, newlyCreatedSession); },
        onsessionclosed: (closedSessionId) => { if (closedSessionId) sessions.delete(closedSessionId); },
      });
      transport.onerror = (error) => { logToStderr('MCP transport error', error); };
      newlyCreatedSession = { server, transport };
      session = newlyCreatedSession;
      transport.onclose = () => { const currentId = transport.sessionId; if (currentId) sessions.delete(currentId); };
      await server.connect(transport);
      connected = true;
    }
    await session.transport.handleRequest(req, res);
    const assignedId = session.transport.sessionId;
    if (assignedId) sessions.set(assignedId, session);
  } catch (error) {
    logToStderr('HTTP request lifecycle error', error);
    if (newlyCreatedSession && (!connected || newlyCreatedSession.transport.sessionId === undefined)) await closeTransportAfterConnectionFailure(newlyCreatedSession.transport);
    throw error;
  }
}

async function closeTransportAfterConnectionFailure(transport: { close: () => Promise<void> }): Promise<void> {
  try { await transport.close(); } catch (error) { logToStderr('transport cleanup failed', error); }
}

function writeHttpRequestError(res: ServerResponse, error: unknown): void {
  if (res.headersSent || res.writableEnded) { if (!res.destroyed) res.destroy(error instanceof Error ? error : undefined); return; }
  writeJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal transport error while handling the MCP request.', data: serializeError(error) } });
}

function writeSessionNotFound(res: ServerResponse): void {
  writeJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'MCP session not found. Reinitialize the connection; Canon state has not been evaluated.' } });
}

function logToStderr(scope: string, error: unknown): void {
  process.stderr.write(`[visual-director] ${scope}: ${JSON.stringify(serializeError(error))}\n`);
}

function headerValue(value: string | string[] | undefined): string | undefined { return Array.isArray(value) ? value[0] : value; }
function writeJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}
