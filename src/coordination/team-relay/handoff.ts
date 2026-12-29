import {redactHandoffText} from '../../agents/session-handoff.js';
import type {HandoffSummary, RelayEvidence, Signal, StructuredPlan} from './types.js';

// 路径从盘符或目录开头整体替换，避免留下用户名。先处理赋值，防止旧规则只遮住引号内的第一个词。
const credentialPath = /(?<![^\s"'`<>，；：=:(])(?:[a-z]:)?(?:[^\s"'`<>，；：=\/\\]*[\/\\])*(?:\.ssh[\/\\]id_[^\s"'`<>]+|\.aws[\/\\]credentials\b|\.config[\/\\]gcloud\b(?:[\/\\][^\s"'`<>]*)?|\.?kube[\/\\]config\b|\.(?:npmrc|netrc)\b)/gi;
const assignment = /(?:\b[\w.-]+["']?\s*=|\b[\w.-]*(?:token|password|passwd|secret|authorization|key|cookie)["']?\s*[:：]|\b(?:bearer|basic|token|api[_-]?key)\s+|(?:密码|口令|密钥|令牌|凭据)(?:\s*[:：=]|\s+))\s*("[^"\r\n]*"|'[^'\r\n]*'|(?:Bearer\s+|Basic\s+)?[^\s,，;；]+)/gi;

export function redactRelayText(text:string) {
  let count = 0;
  const masked = text.replace(credentialPath,()=>{
    count++;
    return '[凭据路径已隐藏]';
  }).replace(assignment,(match,value:string)=>{
    if (value === '<redacted>' || value === '[凭据路径已隐藏]') return match;
    count++;
    return '<redacted>';
  });
  const base = redactHandoffText(masked);
  return {text:base.text,count:count + base.count};
}

export function clean(text:string, limit = 500):string {
  return redactRelayText(text).text.slice(0,limit);
}

export function handoff(packet:StructuredPlan['packet'], evidence:RelayEvidence, failure:Signal, tally?:{count:number}):HandoffSummary {
  function field(value:string,limit=500) {
    const result = redactRelayText(value);
    if (tally) tally.count += result.count;
    return result.text.slice(0,limit);
  }
  return {
    goal:field(packet.originalGoal,4000), progress:field(packet.plan,2000),
    completed:field(evidence.completed || '已完成部分待核对，勿重放副作用'),
    remaining:field(evidence.remaining || packet.extraNote),
    files:packet.files.slice(0,200).map(file=>field(file)), gitStatus:field(packet.gitChanges), tests:field(packet.tests,2000),
    failure, attempts:evidence.attempts, evidence:field(evidence.error || evidence.health || '见运行退出码'),
  };
}
