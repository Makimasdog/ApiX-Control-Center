import { listBots, createBot, updateBot, deleteBot, listBotItems, botItemDetails, createBotItem, updateBotItem, transitionBotItem, commentBotItem, askBotItem, answerBotItem, startBotItemWorker, botItemWorkers, listBotMessages, sendBotMessage, botMessageDetails, replyBotMessage, listBotAutomations, botAutomationDetails, createBotAutomation, updateBotAutomation, deleteBotAutomation, ingestBotAutomationEvent } from '../../control-plane.mjs';
import { get, post, messageLimit, configLimit } from './route-definition.mjs';

export const botsRoutes = [
  // ── Bot 身份层 ──
  // 不传 botId 的旧个人记忆接口继续落到默认 Bot。
  get(/^\/api\/bots$/,()=>listBots()),
  post(/^\/api\/bots$/,({body})=>createBot(body),configLimit),
  post(/^\/api\/bots\/([^/]+)$/,({m,body})=>updateBot(m[1],body),configLimit),
  post(/^\/api\/bots\/([^/]+)\/delete$/,({m})=>deleteBot(m[1]),configLimit),
  // ── Bot 工作项与编排 ──
  // 状态只经 item-store；版本冲突与非法流转由 control-plane 映射成 409。
  get(/^\/api\/bot-items$/,({query})=>listBotItems({botId:query.get('botId')??undefined,status:query.get('status')??undefined})),
  post(/^\/api\/bot-items$/,({body})=>createBotItem(body),configLimit),
  get(/^\/api\/bot-items\/([^/]+)$/,({m})=>botItemDetails(m[1])),
  post(/^\/api\/bot-items\/([^/]+)$/,({m,body})=>updateBotItem(m[1],body),configLimit),
  post(/^\/api\/bot-items\/([^/]+)\/transition$/,({m,body})=>transitionBotItem(m[1],body),configLimit),
  post(/^\/api\/bot-items\/([^/]+)\/comments$/,({m,body})=>commentBotItem(m[1],body),messageLimit),
  post(/^\/api\/bot-items\/([^/]+)\/asks$/,({m,body})=>askBotItem(m[1],body),configLimit),
  post(/^\/api\/bot-items\/([^/]+)\/asks\/([^/]+)\/answer$/,({m,body})=>answerBotItem(m[1],m[2],body),messageLimit),
  // 每个 Bot 的 worker 视图与从工作项直接开工。
  get(/^\/api\/bots\/([^/]+)\/workers$/,({m})=>botItemWorkers(m[1])),
  post(/^\/api\/bots\/([^/]+)\/workers$/,({m,body})=>startBotItemWorker(m[1],body),configLimit),
  // ── Bot 消息与自动化 ──
  // 消息收发按 message id 定位，跨 Bot 读取由 bot-messaging 返回 404。
  get(/^\/api\/bot-messages$/,({query})=>listBotMessages({botId:query.get('botId')??undefined,box:query.get('box')??undefined})),
  post(/^\/api\/bot-messages$/,({body})=>sendBotMessage(body),messageLimit),
  get(/^\/api\/bot-messages\/([^/]+)$/,({m,query})=>botMessageDetails(m[1],{botId:query.get('botId')??undefined})),
  post(/^\/api\/bot-messages\/([^/]+)\/reply$/,({m,body})=>replyBotMessage(m[1],body),messageLimit),
  // events 必须排在 /:id 之前，否则会被当成自动化标识。
  get(/^\/api\/bot-automations$/,({query})=>listBotAutomations({botId:query.get('botId')??undefined})),
  post(/^\/api\/bot-automations$/,({body})=>createBotAutomation(body),configLimit),
  post(/^\/api\/bot-automations\/events$/,({body})=>ingestBotAutomationEvent(body),configLimit),
  get(/^\/api\/bot-automations\/([^/]+)$/,({m,query})=>botAutomationDetails(m[1],{botId:query.get('botId')??undefined})),
  post(/^\/api\/bot-automations\/([^/]+)$/,({m,body})=>updateBotAutomation(m[1],body),configLimit),
  post(/^\/api\/bot-automations\/([^/]+)\/delete$/,({m,body})=>deleteBotAutomation(m[1],body),configLimit),
];
