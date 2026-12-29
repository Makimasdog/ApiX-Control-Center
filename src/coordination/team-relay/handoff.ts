import {redactHandoffText} from '../../agents/session-handoff.js';
import type {HandoffSummary, RelayEvidence, Signal, StructuredPlan} from './types.js';

export function clean(text:string, limit = 500):string {
  const safe = redactHandoffText(text).text
    .replace(/\b[A-Za-z_][\w.-]*\s*=\s*[^\r\n]+/g, '<redacted>')
    .replace(/(?:\b[\w-]*(?:token|password|secret|authorization|key|cookie)["']?\s*[:：]|\b(?:bearer|basic|token|api[_-]?key)\s+)[^\r\n]*/gi, '<redacted>');
  return safe.slice(0, limit);
}

export function handoff(packet:StructuredPlan['packet'], evidence:RelayEvidence, failure:Signal):HandoffSummary {
  return {
    goal:clean(packet.originalGoal,4000), progress:clean(packet.plan,2000),
    completed:clean(evidence.completed || '已完成部分待核对，勿重放副作用'),
    remaining:clean(evidence.remaining || packet.extraNote),
    files:packet.files.slice(0,200).map(file=>clean(file)), gitStatus:clean(packet.gitChanges), tests:clean(packet.tests,2000),
    failure, attempts:evidence.attempts, evidence:clean(evidence.error || evidence.health || '见运行退出码'),
  };
}
