import { request } from 'undici';

export type GitlabProject = {
  id: number;
  path_with_namespace: string;
  default_branch?: string;
  web_url: string;
  archived?: boolean;
  forked_from_project?: unknown;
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

  // You can implement this using GitLab search API or repository tree API.
  // This placeholder assumes you already have logic; replace with your working implementation.
  async findFilesByPattern(
    projectId: number,
    pattern: string,
    ref: string,
  ): Promise<GitlabFileMatch[]> {
    // Implement using:
    // - /projects/:id/repository/tree?ref=...&recursive=true
    // then filter with minimatch
    //
    // Keeping this as a stub so your real existing implementation can be dropped in.
    throw new Error(
      `findFilesByPattern not implemented. Implement using repository tree + minimatch for pattern=${pattern}, ref=${ref}`,
    );
  }
}