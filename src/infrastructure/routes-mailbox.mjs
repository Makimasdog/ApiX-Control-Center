import { registerMailbox, sendMessage, ackMessage, nackMessage, completeMessage, rejectMessage, acquireLock, renewLock, releaseLock, listLocks, attachMessageArtifact } from '../../control-plane.mjs';
import { post, messageLimit, configLimit } from './route-definition.mjs';

export const mailboxRoutes = [
  // ===== 信箱、消息与锁 =====
  // Mailbox 注册与消息生命周期（发送 → ack → complete/reject/nack）
  post(/^\/api\/mailboxes$/,({body})=>registerMailbox(body)),
  post(/^\/api\/messages$/,({body})=>sendMessage(body),messageLimit),
  post(/^\/api\/messages\/([^/]+)\/ack$/,({m,body})=>ackMessage(m[1],body)),
  post(/^\/api\/messages\/([^/]+)\/nack$/,({m,body})=>nackMessage(m[1],body)),
  post(/^\/api\/messages\/([^/]+)\/complete$/,({m,body})=>completeMessage(m[1],body)),
  post(/^\/api\/messages\/([^/]+)\/reject$/,({m,body})=>rejectMessage(m[1],body)),
  // 消息附件（制品关联）
  post(/^\/api\/messages\/([^/]+)\/attachments$/,({m,body})=>attachMessageArtifact(m[1],body),configLimit),
  // 租约锁管理：获取/续租/释放/列表
  post(/^\/api\/locks\/acquire$/,({body})=>acquireLock(body)),
  post(/^\/api\/locks$/,({body})=>listLocks(body.projectId,body.includeReleased===true)),
  post(/^\/api\/locks\/([^/]+)\/renew$/,({m,body})=>renewLock(m[1],body)),
  post(/^\/api\/locks\/([^/]+)\/release$/,({m,body})=>releaseLock(m[1],body)),
];
