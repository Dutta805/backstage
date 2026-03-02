import { request } from 'undici';

export type GitlabProject = {
  id: number;
  path_with_namespace: string;
  default_branch?: string;
  web_url: string;
  archived?: boolean;
  forked_from_project?: unknown;
};

export type GitlabTreeItem = {
  id?: string;
  name: string;
  type: 'tree' | 'blob' | 'commit';
  path: string;
  mode?: string;
};

export type GitlabSubgroup = {
  id: number;
  full_path: string;
};

export type GitlabFileMatch = {
  path: string;
};

export class GitlabBackendClient {
  constructor(
    private readonly apiBase: string,
    private readonly token: string,
  ) {}

  private async api<T>(url: string): Promise<T> {
    const res = await request(url, {
      method: 'GET',
      headers: {
        'PRIVATE-TOKEN': this.token,
      },
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      const body = await res.body.text();
      throw new Error(`GitLab API error ${res.statusCode} for ${url}: ${body}`);
    }

    return (await res.body.json()) as T;
  }

  async getRawFile(projectPath: string, filePath: string, ref: string): Promise<string> {
    const encodedProject = encodeURIComponent(projectPath);
    const encodedFile = encodeURIComponent(filePath);

    const url = `${this.apiBase}/projects/${encodedProject}/repository/files/${encodedFile}/raw?ref=${encodeURIComponent(
      ref,
    )}`;

    const res = await request(url, {
      method: 'GET',
      headers: {
        'PRIVATE-TOKEN': this.token,
      },
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      const body = await res.body.text();
      throw new Error(`GitLab raw file error ${res.statusCode}: ${body}`);
    }

    return await res.body.text();
  }

  async listGroupProjects(
    groupFullPath: string,
    opts: { includeSubgroups: boolean; includeArchived: boolean; skipForked: boolean },
  ): Promise<GitlabProject[]> {
    const url = new URL(`${this.apiBase}/groups/${encodeURIComponent(groupFullPath)}/projects`);
    url.searchParams.set('per_page', '100');
    url.searchParams.set('include_subgroups', String(opts.includeSubgroups));
    if (!opts.includeArchived) url.searchParams.set('archived', 'false');

    const projects = await this.api<GitlabProject[]>(url.toString());

    if (opts.skipForked) {
      return projects.filter(p => !p.forked_from_project);
    }
    return projects;
  }

  async listSubgroups(groupFullPath: string): Promise<GitlabSubgroup[]> {
    const url = new URL(`${this.apiBase}/groups/${encodeURIComponent(groupFullPath)}/subgroups`);
    url.searchParams.set('per_page', '100');
    return this.api<GitlabSubgroup[]>(url.toString());
  }

  async findFilesByPattern(
    projectId: number,
    pattern: string,
    ref: string,
  ): Promise<{ path: string }[]> {
    const allItems: GitlabTreeItem[] = [];
    const perPage = 100;

    // GitLab uses page-based pagination here
    for (let page = 1; page <= 200; page++) {
      const url = new URL(`${this.apiBase}/projects/${projectId}/repository/tree`);
      url.searchParams.set('ref', ref);
      url.searchParams.set('recursive', 'true');
      url.searchParams.set('per_page', String(perPage));
      url.searchParams.set('page', String(page));

      const pageItems = await this.api<GitlabTreeItem[]>(url.toString());
      allItems.push(...pageItems);

      // stop when last page is smaller than per_page
      if (pageItems.length < perPage) break;
    }

    // Only files (blobs)
    const files = allItems.filter(i => i.type === 'blob');

    // Match with minimatch against full path
    const matches = files
      .filter(f =>
        minimatch(f.path, pattern, {
          dot: true,        // include dotfiles
          nocase: false,    // keep case sensitivity (Git paths are case sensitive)
          matchBase: false, // match against full path, not just basename
        }),
      )
      .map(f => ({ path: f.path }));

    // Optional: de-dup just in case
    const unique = new Map<string, { path: string }>();
    for (const m of matches) unique.set(m.path, m);

    return [...unique.values()];
  }
}