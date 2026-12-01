// 旧 CLI 探针桩：一旦被真正启动（stdin 喂入任务）就输出标记，供测试断言「没有走 legacy CLI」。
// 存在且可执行，因此运行时探测会把它当作可用；只有执行时才会留下痕迹。
let input = '';
process.stdin.on('data', (chunk) => { input += chunk.toString(); });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: 'LEGACY-CLI-WAS-INVOKED ' + input.slice(0, 80)}}) + '\n');
  process.stdout.write('{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\n');
});
