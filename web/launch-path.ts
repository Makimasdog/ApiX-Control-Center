export function needsLaunchPreview(path:string, body:unknown):boolean {
  if (!body || typeof body !== 'object') return false;
  const data = body as Record<string,unknown>;
  return /^\/api\/projects\/[^/]+\/flow-runs\/[^/]+\/start$/.test(path)
    || (/^\/api\/decision-gates\/[^/]+\/answer$/.test(path) && ['allow','retry','manually-retry'].includes(String(data.decision)))
    || /^\/api\/(?:agent-sessions\/turns|tasks|tasks\/[^/]+\/(?:resume|recovery)|projects\/[^/]+\/(?:direct-chat\/(?:messages|turns\/[^/]+\/retry)|arenas\/[^/]+\/(?:authorize|synthesize)|acp-session-tasks)|coordination\/sessions\/[^/]+\/dispatch|director\/plans\/[^/]+\/approve|handoffs\/[^/]+\/confirm)$/.test(path)
    || (data.approved===true && /^\/api\/(?:approvals\/[^/]+|projects\/[^/]+\/direct-chat\/turns\/[^/]+\/approval)$/.test(path))
    || (['relay','retry'].includes(String(data.action)) && /^\/api\/tasks\/[^/]+\/recovery-action$/.test(path));
}
