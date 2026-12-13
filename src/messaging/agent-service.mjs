// 员工消息只允许在当前任务和运行范围内收发。

export function createAgentMessaging({ db, row, rows, now }, {
  runtimeController, receiveMessages, ackMessage, nackMessage, completeMessage,
  messageDetails, sendMessage, listMailboxes, coordinator,
}) {
  // ===== Agent 消息与工具通道 =====
  /**
   * receiveAgentMessages - 接收 Agent 消息（员工拉取）
   *
   * @param {Object} actor - 认证后的 Agent 信息（project_id, agent_id, task_id, run_id）
   * @returns {Array} 消息列表
   *
   * 员工通过此函数从信箱拉取发给自己的消息
   * 同时更新 run 的 mailbox_seen_at 时间戳
   */
  function receiveAgentMessages(actor) {
    db.prepare('UPDATE runs SET mailbox_seen_at=? WHERE id=?').run(now(),actor.run_id);
    return receiveMessages({projectId:actor.project_id,agentId:actor.agent_id,targetTaskId:actor.task_id,targetRunId:actor.run_id});
  }
  function sendAgentMessage(actor, input) {
    if (typeof input.idempotencyKey!=='string' || !input.idempotencyKey.trim() || input.idempotencyKey.length>200) throw new Error('消息需要有效的幂等键');
    let targetTaskId = actor.task_id;
    let targetRunId = actor.run_id;
    if (!['apix-director','director'].includes(input.to) && (input.to!==actor.agent_id || input.targetTaskId && input.targetTaskId!==actor.task_id)) {
      const source = row('SELECT plan_id FROM tasks WHERE id=?',actor.task_id);
      const target = row("SELECT t.id,t.plan_id,r.id AS run_id FROM tasks t JOIN runs r ON r.task_id=t.id WHERE t.id=? AND t.project_id=? AND t.employee_id=? AND t.status='running' AND r.status='running' ORDER BY r.rowid DESC LIMIT 1",input.targetTaskId ?? null,actor.project_id,input.to ?? null);
      if (!target || !source?.plan_id || target.plan_id !== source.plan_id) throw new Error('同事交接须指定同一已批准计划中正在运行的目标任务');
      targetTaskId=target.id; targetRunId=target.run_id;
    }
    if (input.replyTo) {
      const request = row('SELECT * FROM agent_messages WHERE id=?',input.replyTo);
      if (!request || request.project_id!==actor.project_id || request.to_agent!==actor.agent_id || request.target_task_id!==actor.task_id || request.target_run_id!==actor.run_id) throw new Error('不能回复其他任务或运行的消息');
    }
    const question=input.payload?.kind==='worker_question';
    if(question){
      const task=row('SELECT * FROM tasks WHERE id=?',actor.task_id);
      if(input.to!=='apix-director'||input.type!=='request'||input.replyTo||runtimeController.details(actor.run_id).backend!=='cli'||!task?.plan_id)throw new Error('文本提问只支持当前 CLI 协作任务发给 ApiX');
      coordinator.assertExecution(task);
      const {question:text,options=[]}=input.payload;
      if(typeof text!=='string'||!text.trim()||text.length>1000||!Array.isArray(options)||options.length>12||options.some(option=>typeof option!=='string'||!option.trim()||option.length>300))throw new Error('员工文本问题或候选项格式无效');
      input={...input,payload:runtimeController.sanitize(actor.run_id,{kind:'worker_question',question:text.trim(),options}),timeoutMs:900000};
    }
    const bound={...input,projectId:actor.project_id,from:actor.agent_id,taskId:actor.task_id,targetTaskId,targetRunId,sourceRunId:actor.run_id,idempotencyKey:`run:${actor.run_id}:${input.idempotencyKey.trim()}`};
    if(!question)return sendMessage(bound);
    db.exec('SAVEPOINT cli_question_open');
    try{
      const message=sendMessage(bound);
      if(!message.duplicate&&message.status!=='rejected')runtimeController.observe(actor.run_id,'interaction.opened',{interactionId:message.id,kind:'question',request:{answerFormat:'cli',questions:[{id:'text',question:message.payload.question,options:message.payload.options.map(label=>({label}))}]}});
      db.exec('RELEASE cli_question_open');
      return message;
    }catch(error){db.exec('ROLLBACK TO cli_question_open; RELEASE cli_question_open');throw error;}
  }
  function handleAgentMessage(actor, id, action, input) {
    const message=messageDetails(id,actor.agent_id).message;
    if(message.project_id!==actor.project_id || message.to_agent!==actor.agent_id || message.target_task_id!==actor.task_id || message.target_run_id!==actor.run_id) throw new Error('消息不属于当前任务与运行');
    const cliReply=action==='complete'&&message.from_agent==='apix-director'&&message.type==='response'&&message.reply_to&&message.payload?.kind==='worker_question_answer';
    const update=({ack:ackMessage,complete:completeMessage,nack:nackMessage})[action];
    if(!cliReply)return update(id,{...input,agentId:actor.agent_id});
    if(!['delivered','processing','completed'].includes(message.status))throw new Error('员工须先领取问题答复');
    db.exec('SAVEPOINT cli_question_received');
    try{
      const result=update(id,{...input,agentId:actor.agent_id});
      if(result.status==='completed')runtimeController.cliReplyReceived(actor.run_id,result.reply_to);
      db.exec('RELEASE cli_question_received');
      return result;
    }catch(error){db.exec('ROLLBACK TO cli_question_received; RELEASE cli_question_received');throw error;}
  }

  function agentTeam(projectId, taskId) {
    const source=taskId ? row('SELECT plan_id FROM tasks WHERE id=? AND project_id=?',taskId,projectId) : null;
    return listMailboxes(projectId).map(m => ({id:m.agent_id,role:m.role,name:row('SELECT name FROM employees WHERE id=?',m.agent_id)?.name ?? m.agent_id,
      tasks:source?.plan_id ? rows("SELECT t.id AS taskId,r.id AS runId,substr(t.prompt,1,200) AS instruction FROM tasks t JOIN runs r ON r.task_id=t.id WHERE t.project_id=? AND t.plan_id=? AND t.employee_id=? AND t.status='running' AND r.status='running'",projectId,source.plan_id,m.agent_id) : []}));
  }

  return { receiveAgentMessages, sendAgentMessage, handleAgentMessage, agentTeam };
}
