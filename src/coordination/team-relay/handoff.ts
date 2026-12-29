import {redactHandoffText} from '../../agents/session-handoff.js';
import type {HandoffSummary, RelayEvidence, Signal, StructuredPlan} from './types.js';

// 盘符前可紧接中文，目录允许空格。用凭据文件后缀限定终点，保留后续说明。
const credentialPath = /(?:(?<![A-Za-z0-9:])[a-z]:[\\/](?:[^\\/\r\n"'，。；：<>:]*[\\/])*|(?<![^\s"'<>，；：=:(])(?:[^\s"'<>，；：:=\/\\]*[\/\\])*)(?:\.ssh[\/\\]id_[^\s\/\\"'，。；）)<>]+|\.aws[\/\\]credentials\b|\.config[\/\\]gcloud\b(?:[\/\\][^\s"'<>]*)?|\.?kube[\/\\]config\b|\.(?:npmrc|netrc)\b)/gi;
const assignment = /(?:(?<![\w-])([A-Za-z_]\w*)\s*=|\b[\w.-]*(?:token|password|passwd|secret|authorization|key|cookie)["']?\s*[:：]|\b(?:bearer|basic|token|api[_-]?key)\s+|["'“‘＂＇]?(密码|口令|密钥|令牌|凭据)["'”’＂＇]?(?:\s*[:：=]|\s+))\s*("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|“[^”\r\n]*”|‘[^’\r\n]*’|＂[^＂\r\n]*＂|＇[^＇\r\n]*＇|(?:Bearer\s+|Basic\s+)?[^\s,，;；]+)/gi;

export function redactRelayText(text:string) {
  let count = 0;
  const masked = text.replace(credentialPath,()=>{
    count++;
    return '[凭据路径已隐藏]';
  }).replace(assignment,(match,key:string|undefined,chinese:string|undefined,value:string)=>{
    if (key && !/^[A-Z_][A-Z0-9_]*$/.test(key) && !/key|token|secret|pass|pwd|credential|auth|cookie/i.test(key)) return match;
    if (chinese && /^(?:[\p{Script=Han}]+[。！？]?|password)$/iu.test(value)) return match;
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
