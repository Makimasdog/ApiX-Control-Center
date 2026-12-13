import { runRuntime, runRuntimeEvents, saveEmployeeRuntime, sendRunMessage, runInteractions, answerRunInteraction, employeeDetails, executionSettings, employeeCapability, schedulingView } from '../../control-plane.mjs';
import { get, post, messageLimit, configLimit } from './route-definition.mjs';

export const interactionRoutes = [
  // 员工运行、交互与排程
  get(/^\/api\/projects\/([^/]+)\/execution$/,({m})=>executionSettings(m[1])),
  get(/^\/api\/runs\/([^/]+)\/runtime$/,({m})=>runRuntime(m[1])),
  get(/^\/api\/runs\/([^/]+)\/runtime-events$/,({m,query})=>runRuntimeEvents(m[1],Object.fromEntries(query))),
  get(/^\/api\/runs\/([^/]+)\/interactions$/,({m})=>runInteractions(m[1])),
  post(/^\/api\/employees\/([^/]+)\/runtime-settings$/,({m,body})=>saveEmployeeRuntime(m[1],body),configLimit),
  post(/^\/api\/runs\/([^/]+)\/messages$/,({m,body})=>sendRunMessage(m[1],body),messageLimit),
  post(/^\/api\/runs\/([^/]+)\/interactions\/([^/]+)\/answer$/,({m,body})=>answerRunInteraction(m[1],m[2],body),messageLimit),
  get(/^\/api\/employees\/([^/]+)\/details$/,({m})=>employeeDetails(m[1])),
  get(/^\/api\/employees\/([^/]+)\/capabilities$/,({m})=>employeeCapability(m[1])),
  get(/^\/api\/projects\/([^/]+)\/scheduling$/,({m})=>schedulingView(m[1])),
];
