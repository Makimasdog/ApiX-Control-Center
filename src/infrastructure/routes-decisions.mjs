import { decisionGateList, decisionGateDetails, answerDecisionGate, resolveDecisionGate, decisionGatePolicy, saveDecisionGatePolicy, openDecisionGate, markDecisionGatesRead } from '../../control-plane.mjs';
import { get, post, configLimit } from './route-definition.mjs';

export const decisionRoutes = [
  // 决策门：待人工拍板的统一列表（计数 + 折叠 + 打扰策略）
  get(/^\/api\/projects\/([^/]+)\/decision-gates$/,({m,query})=>decisionGateList(m[1],{foldCap:query.has('foldCap')?Number(query.get('foldCap')):undefined,includeClosed:query.get('includeClosed')==='1'})),
  get(/^\/api\/decision-gates\/([^/]+)$/,({m})=>decisionGateDetails(m[1])??null),
  get(/^\/api\/projects\/([^/]+)\/decision-gate-policy$/,({m})=>decisionGatePolicy(m[1])),
  post(/^\/api\/projects\/([^/]+)\/decision-gates$/,({m,body})=>openDecisionGate({...body,projectId:m[1]}),configLimit),
  post(/^\/api\/projects\/([^/]+)\/decision-gate-policy$/,({m,body})=>saveDecisionGatePolicy(m[1],body),configLimit),
  post(/^\/api\/decision-gates\/([^/]+)\/answer$/,({m,body})=>answerDecisionGate(m[1],body),configLimit),
  post(/^\/api\/decision-gates\/([^/]+)\/resolve$/,({m,body})=>resolveDecisionGate(m[1],body),configLimit),
  // 批量标已读：停止重复提醒并记录 readAt，不关闭门也不替人作答
  post(/^\/api\/projects\/([^/]+)\/decision-gates\/read$/,({m,body})=>markDecisionGatesRead(m[1],body),configLimit,{strictOwner:true}),
];
