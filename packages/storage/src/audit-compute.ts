import type {
  AccessAuditIpSummary,
  AccessAuditLogRecord,
  AccessAuditProjectSummary,
  AccessAuditTokenSummary,
  AdminAuditOverviewResponse,
} from '@prooftrace/protocol';

export function buildAccessAuditOverview(params: {
  rows: AccessAuditLogRecord[];
  fromIso: string;
  toIso: string;
  hours: number;
  projectId: string | null;
  projectNameMap: Map<string, string>;
  logLimit: number;
}): AdminAuditOverviewResponse {
  const { rows, fromIso, toIso, hours, projectId, projectNameMap, logLimit } = params;

  let mcpRequests = 0;
  let apiRequests = 0;
  let authRequests = 0;
  let adminRequests = 0;
  let deniedRequests = 0;
  let errorRequests = 0;

  const uniqueIps = new Set<string>();
  const uniqueActors = new Set<string>();
  const uniqueTokens = new Set<string>();
  const uniqueProjects = new Set<string>();

  const ipMap = new Map<
    string,
    {
      client_ip: string;
      request_count: number;
      mcp_count: number;
      api_count: number;
      auth_count: number;
      denied_count: number;
      projects: Set<string>;
      actors: Set<string>;
      token_names: Set<string>;
      first_seen_at: string;
      last_seen_at: string;
    }
  >();

  const projMap = new Map<
    string,
    {
      project_id: string;
      project_name: string;
      request_count: number;
      mcp_count: number;
      ips: Set<string>;
      denied_count: number;
      last_seen_at: string;
    }
  >();

  const tokMap = new Map<
    string,
    {
      token_id: string;
      token_name: string;
      token_prefix: string;
      actor_user_id: string;
      actor_name: string;
      request_count: number;
      ips: Set<string>;
      denied_count: number;
      last_seen_ip: string;
      last_seen_at: string;
    }
  >();

  for (const row of rows) {
    if (row.channel === 'mcp') mcpRequests++;
    else if (row.channel === 'api') apiRequests++;
    else if (row.channel === 'auth') authRequests++;
    else if (row.channel === 'admin') adminRequests++;

    if (row.outcome === 'denied') deniedRequests++;
    else if (row.outcome === 'error') errorRequests++;

    const ip = row.client_ip || 'unknown';
    if (row.client_ip) uniqueIps.add(row.client_ip);
    if (row.actor_user_id) uniqueActors.add(row.actor_user_id);
    if (row.token_id) uniqueTokens.add(row.token_id);
    if (row.project_id) uniqueProjects.add(row.project_id);

    // Aggregate by IP
    let ipAgg = ipMap.get(ip);
    if (!ipAgg) {
      ipAgg = {
        client_ip: ip,
        request_count: 0,
        mcp_count: 0,
        api_count: 0,
        auth_count: 0,
        denied_count: 0,
        projects: new Set(),
        actors: new Set(),
        token_names: new Set(),
        first_seen_at: row.created_at,
        last_seen_at: row.created_at,
      };
      ipMap.set(ip, ipAgg);
    }
    ipAgg.request_count++;
    if (row.channel === 'mcp') ipAgg.mcp_count++;
    else if (row.channel === 'api') ipAgg.api_count++;
    else if (row.channel === 'auth') ipAgg.auth_count++;
    if (row.outcome === 'denied') ipAgg.denied_count++;
    if (row.project_id) ipAgg.projects.add(row.project_id);
    if (row.actor_name) ipAgg.actors.add(row.actor_name);
    else if (row.actor_user_id) ipAgg.actors.add(row.actor_user_id);
    if (row.token_name) ipAgg.token_names.add(row.token_name);
    if (row.created_at < ipAgg.first_seen_at) ipAgg.first_seen_at = row.created_at;
    if (row.created_at > ipAgg.last_seen_at) ipAgg.last_seen_at = row.created_at;

    // Aggregate by Project
    if (row.project_id) {
      let projAgg = projMap.get(row.project_id);
      if (!projAgg) {
        projAgg = {
          project_id: row.project_id,
          project_name: projectNameMap.get(row.project_id) ?? row.project_id,
          request_count: 0,
          mcp_count: 0,
          ips: new Set(),
          denied_count: 0,
          last_seen_at: row.created_at,
        };
        projMap.set(row.project_id, projAgg);
      }
      projAgg.request_count++;
      if (row.channel === 'mcp') projAgg.mcp_count++;
      if (row.client_ip) projAgg.ips.add(row.client_ip);
      if (row.outcome === 'denied') projAgg.denied_count++;
      if (row.created_at > projAgg.last_seen_at) projAgg.last_seen_at = row.created_at;
    }

    // Aggregate by Token
    if (row.token_id) {
      let tokAgg = tokMap.get(row.token_id);
      if (!tokAgg) {
        tokAgg = {
          token_id: row.token_id,
          token_name: row.token_name || row.token_id,
          token_prefix: row.token_prefix || '',
          actor_user_id: row.actor_user_id || '',
          actor_name: row.actor_name || row.actor_user_id || '',
          request_count: 0,
          ips: new Set(),
          denied_count: 0,
          last_seen_ip: row.client_ip || '',
          last_seen_at: row.created_at,
        };
        tokMap.set(row.token_id, tokAgg);
      }
      tokAgg.request_count++;
      if (row.client_ip) tokAgg.ips.add(row.client_ip);
      if (row.outcome === 'denied') tokAgg.denied_count++;
      if (row.created_at > tokAgg.last_seen_at) {
        tokAgg.last_seen_at = row.created_at;
        if (row.client_ip) tokAgg.last_seen_ip = row.client_ip;
      }
    }
  }

  const byIp: AccessAuditIpSummary[] = Array.from(ipMap.values())
    .sort((a, b) => b.request_count - a.request_count || b.last_seen_at.localeCompare(a.last_seen_at))
    .slice(0, 100)
    .map((item) => ({
      client_ip: item.client_ip,
      request_count: item.request_count,
      mcp_count: item.mcp_count,
      api_count: item.api_count,
      auth_count: item.auth_count,
      denied_count: item.denied_count,
      projects: Array.from(item.projects).slice(0, 20),
      actors: Array.from(item.actors).slice(0, 20),
      token_names: Array.from(item.token_names).slice(0, 20),
      first_seen_at: item.first_seen_at,
      last_seen_at: item.last_seen_at,
    }));

  const byProject: AccessAuditProjectSummary[] = Array.from(projMap.values())
    .sort((a, b) => b.request_count - a.request_count || b.last_seen_at.localeCompare(a.last_seen_at))
    .slice(0, 100)
    .map((item) => ({
      project_id: item.project_id,
      project_name: item.project_name,
      request_count: item.request_count,
      mcp_count: item.mcp_count,
      unique_ips: item.ips.size,
      denied_count: item.denied_count,
      last_seen_at: item.last_seen_at,
    }));

  const byToken: AccessAuditTokenSummary[] = Array.from(tokMap.values())
    .sort((a, b) => b.request_count - a.request_count || b.last_seen_at.localeCompare(a.last_seen_at))
    .slice(0, 100)
    .map((item) => ({
      token_id: item.token_id,
      token_name: item.token_name,
      token_prefix: item.token_prefix,
      actor_user_id: item.actor_user_id,
      actor_name: item.actor_name,
      request_count: item.request_count,
      unique_ips: item.ips.size,
      denied_count: item.denied_count,
      last_seen_ip: item.last_seen_ip,
      last_seen_at: item.last_seen_at,
    }));

  return {
    from_ts: fromIso,
    to_ts: toIso,
    hours,
    project_id: projectId,
    summary: {
      total_requests: rows.length,
      mcp_requests: mcpRequests,
      api_requests: apiRequests,
      auth_requests: authRequests,
      admin_requests: adminRequests,
      denied_requests: deniedRequests,
      error_requests: errorRequests,
      unique_ips: uniqueIps.size,
      unique_actors: uniqueActors.size,
      unique_tokens: uniqueTokens.size,
      unique_projects: uniqueProjects.size,
    },
    by_ip: byIp,
    by_project: byProject,
    by_token: byToken,
    logs: rows.slice(0, logLimit),
  };
}
