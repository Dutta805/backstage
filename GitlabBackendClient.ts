// packages/backend/src/modules/catalog-monorepo-gitlab/GitlabBackendClient.ts
import fetch from 'cross-fetch';
import { minimatch } from 'minimatch';

export type GitlabProject = {
  id: number;
  path_with_namespace: string;
  default_branch?: string;
  archived?: boolean;
  forked_from_project?: unknown;
};

export type GitlabGroup = {
  id: number;
  full_path: string;
};

export type GitlabTreeItem = {
  id?: string;
  name: string;
  type: 'tree' | 'blob';
  path: string;
  mode?: string;
};

export type GitlabFileMatch = {
  path: string;
};

export class GitlabBackendClient {
  constructor(
    private readonly apiBase: string, // e.g. https://<host>/api/v4
    private readonly token: string,
  ) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const url = `${this.apiBase}${path}`;
    const resp = await fetch(url, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`GitLab API ${resp.status} ${resp.statusText} for ${url}: ${body}`);
    }
    return (await resp.json()) as T;
  }

  async getRawFile(projectPath: string, filePath: string, ref: string): Promise<string> {
    // GitLab expects URL-encoded project path
    const encodedProject = encodeURIComponent(projectPath);
    const encodedFile = encodeURIComponent(filePath);
    const path = `/projects/${encodedProject}/repository/files/${encodedFile}/raw?ref=${encodeURIComponent(
      ref,
    )}`;
    const url = `${this.apiBase}${path}`;

    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`GitLab raw file fetch failed ${resp.status} for ${url}: ${body}`);
    }
    return await resp.text();
  }

  async listGroupProjects(
    groupPath: string,
    opts: { includeSubgroups: boolean; includeArchived: boolean; skipForked: boolean },
  ): Promise<GitlabProject[]> {
    const encodedGroup = encodeURIComponent(groupPath);
    const perPage = 100;
    let page = 1;
    const out: GitlabProject[] = [];

    while (true) {
      const qs = new URLSearchParams({
        per_page: String(perPage),
        page: String(page),
        include_subgroups: String(opts.includeSubgroups),
        archived: String(opts.includeArchived),
      });
      const items = await this.request<GitlabProject[]>(
        `/groups/${encodedGroup}/projects?${qs.toString()}`,
      );

      const filtered = items.filter(p => {
        if (opts.skipForked && p.forked_from_project) return false;
        return true;
      });

      out.push(...filtered);

      if (items.length < perPage) break;
      page += 1;
    }

    return out;
  }

  async listSubgroups(parentGroupPath: string): Promise<GitlabGroup[]> {
    const encodedGroup = encodeURIComponent(parentGroupPath);
    const perPage = 100;
    let page = 1;
    const out: GitlabGroup[] = [];

    while (true) {
      const qs = new URLSearchParams({ per_page: String(perPage), page: String(page) });
      const items = await this.request<GitlabGroup[]>(
        `/groups/${encodedGroup}/subgroups?${qs.toString()}`,
      );
      out.push(...items);
      if (items.length < perPage) break;
      page += 1;
    }

    return out;
  }

  async getProject(projectPathOrId: string | number): Promise<GitlabProject> {
    const encoded = encodeURIComponent(String(projectPathOrId));
    return await this.request<GitlabProject>(`/projects/${encoded}`);
  }

  /**
   * Finds files matching a glob pattern using repository tree + minimatch.
   * pattern examples:
   *  - "**/catalog-info.yaml"
   *  - "services/*/catalog-info.yaml"
   */
  async findFilesByPattern(
    projectId: number,
    pattern: string,
    ref: string,
  ): Promise<GitlabFileMatch[]> {
    const perPage = 100;
    let page = 1;
    const matches: GitlabFileMatch[] = [];

    // GitLab returns the full tree when recursive=true
    while (true) {
      const qs = new URLSearchParams({
        ref,
        recursive: 'true',
        per_page: String(perPage),
        page: String(page),
      });

      const items = await this.request<GitlabTreeItem[]>(
        `/projects/${encodeURIComponent(String(projectId))}/repository/tree?${qs.toString()}`,
      );

      for (const item of items) {
        if (item.type !== 'blob') continue;
        if (minimatch(item.path, pattern, { dot: true })) {
          matches.push({ path: item.path });
        }
      }

      if (items.length < perPage) break;
      page += 1;
    }

    return matches;
  }
}