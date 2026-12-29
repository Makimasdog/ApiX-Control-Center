import {prepareRelay, recommendRelay} from './service.js';
import type {RelayDeps, RelayRequest} from './types.js';

type Context = {m:RegExpMatchArray; body:Record<string,unknown>};

function request({m,body}:Context, preview:boolean):RelayRequest {
  function invalid():never { throw Object.assign(new Error('接力参数无效或路径与请求体不一致'),{statusCode:400}); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid();
  const projectId = preview ? body.projectId : m[1];
  const taskId = preview ? m[1] : body.taskId;
  const {employeeId,exclusionEmployeeIds,maxSuggestions,signal,failedTestCommands} = body;
  const id = (v:unknown):v is string=>typeof v === 'string' && !!v.trim() && v.length <= 200;
  if (!id(projectId) || !id(taskId) || (body.projectId !== undefined && body.projectId !== projectId) ||
      (body.taskId !== undefined && body.taskId !== taskId)) invalid();
  if (employeeId !== undefined && !id(employeeId)) invalid();
  if (exclusionEmployeeIds !== undefined && (!Array.isArray(exclusionEmployeeIds) || !exclusionEmployeeIds.every(id))) invalid();
  if (maxSuggestions !== undefined && (typeof maxSuggestions !== 'number' || !Number.isInteger(maxSuggestions) || maxSuggestions < 1 || maxSuggestions > 20)) invalid();
  if (signal !== undefined && !id(signal)) invalid();
  if (failedTestCommands !== undefined && (!Array.isArray(failedTestCommands) || !failedTestCommands.every(v=>typeof v === 'string'))) invalid();
  return {projectId,taskId,employeeId,exclusionEmployeeIds,maxSuggestions,signal,failedTestCommands};
}

export function createTeamRelayRoutes(deps:RelayDeps) {
  const owner = {method:'POST',strictOwner:true,limit:[65536,true]};
  return [
    {...owner,pattern:/^\/api\/projects\/([^/]+)\/team-relay\/evaluate$/,handler:(ctx:Context)=>recommendRelay(request(ctx,false),deps)},
    {...owner,pattern:/^\/api\/tasks\/([^/]+)\/team-relay\/preview$/,handler:(ctx:Context)=>prepareRelay(request(ctx,true),deps)},
  ];
}
