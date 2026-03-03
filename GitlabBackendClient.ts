// packages/backend/src/plugins/catalog-monorepo-gitlab/GitlabBackendClient.ts
import { LoggerService } from '@backstage/backend-plugin-api';
import fetch from 'node-fetch';
import minimatch from 'minimatch';

export type GitlabFileMatch = {
  projectId: number;
  projectPath: string; // full_path (namespace/project)
  ref: string;
  filePath: string; // path inside repo
};

type Ctor = {
  host: string; // e.g. natwest.gitlab-dedicated.com
  token: string;
  logger: LoggerService;
};

export class GitlabBackendClient {
  private readonly apiBaseUrl: string;
  private readonly token: string;
  private readonly logger: LoggerService;

  constructor(opts: Ctor) {
    this.apiBaseUrl = `https://${opts.host}/api/v4`;
    this.token = opts.token;
    this.logger = opts.logger;
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const url = `${this.apiBaseUrl}${path}`;
    const resp = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'PRIVATE-TOKEN': this.token,
        ...(init?.headers ?? {}),
      },
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`GitLab API ${resp.status} ${resp.statusText} for ${url}: ${text}`);
    }

    return (await resp.json()) as T;
  }

  private async requestText(path: string, init?: RequestInit): Promise<string> {
    const url = `${this.apiBaseUrl}${path}`;
    const resp = await fetch(url, {
      ...init,
      headers: {
        'PRIVATE-TOKEN': this.token,
        ...(init?.headers ?? {}),
      },
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`GitLab API ${resp.status} ${resp.statusText} for ${url}: ${text}`);
    }

    return await resp.text();
  }

  async getProjectIdByPath(projectPath: string): Promise<number> {
    const encoded = encodeURIComponent(projectPath);
    const project = await this.requestJson<{ id: number }>(`/projects/${encoded}`);
    return project.id;
  }

  async getFile(params: { projectPath: string; filePath: string; ref: string }): Promise<string> {
    const projectId = await this.getProjectIdByPath(params.projectPath);
    const filePathEnc = encodeURIComponent(params.filePath);
    const refEnc = encodeURIComponent(params.ref);

    // GitLab returns base64 content for repository files
    const data = await this.requestJson<{ content: string; encoding: string }>(
      `/projects/${projectId}/repository/files/${filePathEnc}?ref=${refEnc}`,
    );

    if (data.encoding !== 'base64') {
      throw new Error(`Unexpected encoding for ${params.projectPath}/${params.filePath}: ${data.encoding}`);
    }
    return Buffer.from(data.content, 'base64').toString('utf8');
  }

  async listSubgroups(groupFullPath: string): Promise<Array<{ full_path: string }>> {
    const enc = encodeURIComponent(groupFullPath);
    // GitLab groups API expects numeric ID OR URL-encoded full path in some setups; most support full path.
    // If yours doesn’t, change this to resolve group ID first.
    return await this.requestJson(`/groups/${enc}/subgroups?per_page=100`);
  }

  async listGroupProjects(groupFullPath: string, opts?: { includeSubgroups?: boolean }): Promise<Array<{ id: number; path_with_namespace: string; archived: boolean; forked_from_project?: unknown }>> {
    const enc = encodeURIComponent(groupFullPath);
    const includeSubgroups = opts?.includeSubgroups ? 'true' : 'false';
    return await this.requestJson(`/groups/${enc}/projects?per_page=100&include_subgroups=${includeSubgroups}`);
  }

  /**
   * ✅ IMPLEMENTED
   * Uses repository tree (recursive) and filters by minimatch pattern e.g. "**/catalog-info.yaml"
   */
  async findFilesByPattern(projectId: number, pattern: string, ref: string): Promise<string[]> {
    const matches: string[] = [];
    let page = 1;

    while (true) {
      const refEnc = encodeURIComponent(ref);
      const items = await this.requestJson<
        Array<{ type: 'blob' | 'tree'; path: string; name: string }>
      >(`/projects/${projectId}/repository/tree?ref=${refEnc}&recursive=true&per_page=100&page=${page}`);

      if (!items.length) break;

      for (const it of items) {
        if (it.type !== 'blob') continue;
        if (minimatch(it.path, pattern, { dot: true, nocase: false })) {
          matches.push(it.path);
        }
      }

      // If results are always exactly 100, continue; otherwise done.
      if (items.length < 100) break;
      page += 1;
    }

    return matches;
  }
}