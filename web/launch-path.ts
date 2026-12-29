export function needsLaunchPreview(path:string, body:unknown):boolean {
  if (!body || typeof body !== 'object') return false;
  const data = body as Record<string,unknown>;
  if(/^\/api\/team-runs\/[^/]+\/(confirm|resume|reassign|revise|decide)$/.test(path))return true;
  if (/^\/api\/assistant\/sessions\/[^/]+\/(?:channel-messages|messages|tasks)$/.test(path)) return data.taskLimits!=null;
  if (/^\/api\/assistant\/sessions\/[^/]+\/delivery-review$/.test(path)) return data.action==='independent';
  if (/^\/api\/coordination\/sessions\/[^/]+\/planning-meetings$/.test(path)) return true;
  return /^\/api\/projects\/[^/]+\/flow-runs\/[^/]+\/start$/.test(path)
    || (/^\/api\/decision-gates\/[^/]+\/answer$/.test(path) && ['allow','retry','manually-retry'].includes(String(data.decision)))
    || /^\/api\/(?:agent-sessions\/turns|tasks|tasks\/[^/]+\/(?:resume|recovery)|projects\/[^/]+\/(?:direct-chat\/(?:messages|turns\/[^/]+\/retry)|arenas\/[^/]+\/(?:authorize|synthesize)|acp-session-tasks)|coordination\/sessions\/[^/]+\/dispatch|director\/plans\/[^/]+\/approve|handoffs\/[^/]+\/confirm)$/.test(path)
    || (data.approved===true && /^\/api\/(?:approvals\/[^/]+|projects\/[^/]+\/direct-chat\/turns\/[^/]+\/approval)$/.test(path))
    || (['relay','retry'].includes(String(data.action)) && /^\/api\/tasks\/[^/]+\/recovery-action$/.test(path));
}
