import {clearLine, cursorTo, emitKeypressEvents, moveCursor} from 'node:readline';
import {EventEmitter} from 'node:events';
import {cells as plainCells, fit as plainFit} from './layout.mjs';
import {fileCompletion} from './file-completion.mjs';

const MARK = '❯';
const PLACEHOLDER = '输入消息，/ 选命令，@ 引用文件';
const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
const CRLF = '\r\n';
const SEGMENTER = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

// 终端输入编辑器。stdin 的 raw 模式与整块屏幕的清理都由调用方负责：
// 调用方拿到 {result,erase,draw,close} 后自行 erase()/draw()，异步消息到达时
// 先 erase() 再打印再 draw()，草稿与光标状态都保存在编辑器内部因此不会丢。
export function openEditor({input, out, history = [], commands = [], prompt = '', footer, paint, width, fit, cells,
  initialText = '', onInterrupt, projectPath, busy = false, onChange, onClear} = {}){
  const paintCode = paint ?? ((code, text) => 'NO_COLOR' in process.env || process.env.TERM === 'dumb' ? text : `\x1b[${code}m${text}\x1b[0m`);
  const cellWidth = cells ?? plainCells;
  const truncate = fit ?? plainFit;
  const columns = width ?? (() => Math.max(12, Math.min(92, (out.columns || 80) - 2)));
  const commandList = Array.isArray(commands) ? commands.filter(item => item && item.name) : [];
  const hint = String(prompt ?? '');
  const write = text => out.write(text);
  const cols = () => Math.max(2, Math.min((out.columns || 80) - 3, Math.floor(Number(columns()) || 20)));
  const rowsOnScreen = () => {
    const height = out.rows || 24;
    return busy ? Math.min(height, Math.max(5, Math.floor(height / 2))) : height;
  };
  const files = fileCompletion(projectPath);
  let search = null;

  // text 为原文，cursor 为字素序号；中文与 emoji 都按字素编辑与定位。
  const state = {text: '', cursor: 0, sel: 0, selMoved: false, dismissed: null, histIndex: -1, draft: ''};
  const measured = new Map();
  let segments = {text: null, list: []};
  let pasting = false, pasted = '', scheduled = false, finished = false;
  let drawn = 0, drawnCursor = 0;
  let settle;
  const result = new Promise(resolve => {
    settle = resolve;
  });

  setText(String(initialText ?? '').replace(/\r\n?/g, '\n'));
  let lastText = state.text;
  function graphemes(){
    if (segments.text !== state.text){
      const list = [];
      for (const part of SEGMENTER.segment(state.text)) list.push(part.segment);
      segments = {text: state.text, list};
    }
    return segments.list;
  }
  function countGraphemes(text){
    return [...SEGMENTER.segment(text)].length;
  }
  // 字素序号 -> 字符串下标，用于按字素切分原文。
  function offsetAt(index){
    const list = graphemes();
    if (index <= 0) return 0;
    if (index >= list.length) return state.text.length;
    let offset = 0;
    for (let i = 0; i < index; i++) offset += list[i].length;
    return offset;
  }
  function measure(text){
    let value = measured.get(text);
    if (value === undefined){
      value = Math.max(0, Math.floor(Number(cellWidth(text)) || 0));
      measured.set(text, value);
    }
    return value;
  }

  // 一次编辑后：退出历史回溯、重新显示命令列表、把选中项归零。
  function touch(){
    state.histIndex = -1;
    state.dismissed = null;
    state.sel = 0;
    state.selMoved = false;
  }
  function insert(text){
    const clean = String(text ?? '').replace(/\r\n?/g, '\n');
    if (!clean) return;
    const offset = offsetAt(state.cursor);
    state.text = state.text.slice(0, offset) + clean + state.text.slice(offset);
    state.cursor = countGraphemes(state.text.slice(0, offset + clean.length));
    segments.text = null;
    touch();
  }
  function backspace(){
    if (state.cursor <= 0) return;
    const end = offsetAt(state.cursor);
    const start = offsetAt(state.cursor - 1);
    state.text = state.text.slice(0, start) + state.text.slice(end);
    state.cursor -= 1;
    segments.text = null;
    touch();
  }
  function deleteForward(){
    if (state.cursor >= graphemes().length) return;
    const start = offsetAt(state.cursor);
    const end = offsetAt(state.cursor + 1);
    state.text = state.text.slice(0, start) + state.text.slice(end);
    segments.text = null;
    touch();
  }

  // 折行排布：每行记录字素区间，供渲染、上下移动与行首行尾使用。
  function layout(){
    const w = cols();
    const list = graphemes();
    const rows = [{chars: [], start: 0, end: 0}];
    let used = 0, row = 0, col = 0;
    for (let i = 0; i < list.length; i++){
      const ch = list[i];
      const cw = ch === '\n' ? 0 : Math.max(1, measure(ch));
      if (used + cw > w && used > 0){
        rows.push({chars: [], start: i, end: i});
        used = 0;
      }
      if (state.cursor === i){
        row = rows.length - 1;
        col = used;
      }
      if (ch === '\n'){
        rows[rows.length - 1].end = i;
        rows.push({chars: [], start: i + 1, end: i + 1});
        used = 0;
        continue;
      }
      const current = rows[rows.length - 1];
      current.chars.push({ch, cw, index: i});
      current.end = i + 1;
      used += cw;
    }
    if (state.cursor >= list.length){
      row = rows.length - 1;
      col = used;
    }
    return {rows, row, col, w};
  }
  function indexAtCell(row, target){
    let used = 0;
    for (const item of row.chars){
      if (used + item.cw > target) return item.index;
      used += item.cw;
    }
    return row.end;
  }
  function moveVertical(delta){
    const {rows, row, col} = layout();
    const target = rows[row + delta];
    if (!target) return false;
    state.cursor = indexAtCell(target, col);
    return true;
  }

  // 命令列表：只有单个以 / 开头的 token 才显示，Esc 收起后需再次编辑才回来。
  function matches(){
    if (search !== null){
      const query = search.toLowerCase();
      return history.slice(-200).reverse().filter(text => text.toLowerCase().includes(query)).map(name => ({name}));
    }
    if (state.dismissed === state.text) return [];
    if (projectPath && state.text.includes('@')){
      const list = files(state.text, offsetAt(state.cursor));
      if (list.length) state.sel = Math.min(state.sel, list.length - 1);
      return list;
    }
    const text = state.text;
    if (!text.startsWith('/')) return [];
    if (/\s/.test(text)){
      const sub = /^(\/\S+)\s+([^\s]*)$/.exec(text);
      if (!sub) return [];
      const parent = commandList.find(item => String(item.name).toLowerCase() === sub[1].toLowerCase() && Array.isArray(item.subcommands));
      if (!parent) return [];
      const prefix = `${sub[1].toLowerCase()} ${sub[2].toLowerCase()}`;
      const list = parent.subcommands.filter(item => String(item.name).toLowerCase().startsWith(prefix));
      if (list.length && state.sel > list.length - 1) state.sel = list.length - 1;
      return list;
    }
    const token = text.toLowerCase();
    const list = commandList.filter(item => String(item.name).toLowerCase().startsWith(token));
    if (!list.length && /\p{Script=Han}/u.test(token)){
      list.push(...commandList.filter(item => item.description?.includes(token.slice(1))));
    }
    if (list.length && state.sel > list.length - 1) state.sel = list.length - 1;
    return list;
  }
  function selected(list){
    return list[Math.min(state.sel, list.length - 1)];
  }
  function setText(text){
    state.text = text;
    segments.text = null;
    state.cursor = graphemes().length;
    state.dismissed = null;
    state.sel = 0;
    state.selMoved = false;
  }
  function historyUp(){
    if (!history.length) return false;
    if (state.histIndex === -1){
      state.draft = state.text;
      state.histIndex = history.length - 1;
    }else if (state.histIndex > 0) state.histIndex -= 1;
    else return false;
    setText(String(history[state.histIndex] ?? ''));
    return true;
  }
  function historyDown(){
    if (state.histIndex === -1) return false;
    if (state.histIndex < history.length - 1){
      state.histIndex += 1;
      setText(String(history[state.histIndex] ?? ''));
    }else{
      state.histIndex = -1;
      setText(state.draft);
    }
    return true;
  }

  function footerText(){
    if (typeof footer !== 'function') return '';
    try{
      const text = footer();
      return text ? String(text) : '';
    }catch{
      return '';
    }
  }

  function render(){
    const {rows, row, col, w} = layout();
    const height = rowsOnScreen();
    const list = matches();
    // 空闲时命令菜单的操作提示占用底栏，运行中始终保留上层的停止和排队状态。
    const commandMenu = search === null && list.length && !list[0].token;
    const foot = height > 1 && (busy || !commandMenu) ? footerText() : '';
    const lines = [];
    const remaining = height - Number(Boolean(foot));
    const rule = paintCode('90', '─'.repeat(w + 2));
    if (search !== null && remaining >= 2){
      lines.push(paintCode('36', truncate('历史 › ' + search + (list.length ? '' : '  无匹配'), w + 2)));
    }else if (remaining >= 4){
      if (hint && remaining >= 5) lines.push(paintCode('36', truncate(hint, w + 2)));
      lines.push(rule);
    }else if (hint && remaining >= 3) lines.push(paintCode('36', truncate(hint, w + 2)));
    const top = lines.length;
    const bottom = remaining - top >= 3;
    const available = remaining - top - Number(bottom);
    const reserved = Math.min(rows.length, 3, Math.ceil(available / 2));
    const visible = Math.min(list.length, 8, available - reserved);
    const help = visible > 0 && available - visible >= 4;
    const maxRows = available - visible - Number(help);
    const first = Math.max(0, row - maxRows + 1);
    rows.slice(first, first + maxRows).forEach((item, i) => {
      const prefix = i === 0 ? paintCode('1;36', MARK) + ' ' : '  ';
      const content = item.chars.map(cell => cell.ch.replace(/\p{Cc}/gu, ' ')).join('');
      lines.push(prefix + (state.text ? content : paintCode('90', truncate(busy ? '输入下一条消息…' : hint ? '输入内容…' : PLACEHOLDER, w))));
    });
    if (bottom) lines.push(rule);
    const start = Math.min(Math.max(0, state.sel - Math.floor(visible / 2)), list.length - visible);
    for (let i = start; i < start + visible; i++){
      const item = list[i];
      const label = item.description ? item.name + '  ' + item.description : item.name;
      const line = truncate(label, w);
      lines.push(i === state.sel ? paintCode('1;36', MARK + ' ' + line) : '  ' + paintCode('90', line));
    }
    if (help){
      const action = search !== null ? 'Enter 取用' : list[0].token ? 'Tab 补全' : 'Tab 补全  Enter 执行';
      lines.push(paintCode('90', truncate('  ' + (state.sel + 1) + '/' + list.length + '  ↑↓ 选择  ' + action + '  Esc 收起', w + 2)));
    }
    if (foot) lines.push(plainCells(foot) > w + 2 || /[\r\n]/.test(foot) ? truncate(foot, w + 2) : foot);
    const cursorLine = top + row - first;
    write(lines.join(CRLF));
    const up = lines.length - 1 - cursorLine;
    if (up > 0) moveCursor(out, 0, -up);
    cursorTo(out, 2 + col);
    drawn = lines.length;
    drawnCursor = cursorLine;
  }

  // 只擦除已绘制的行，保留上方预览和编辑区外的输出。
  function erase(){
    scheduled = false;
    if (!drawn) return;
    if (drawnCursor > 0) moveCursor(out, 0, -drawnCursor);
    cursorTo(out, 0);
    for (let i = 0; i < drawn; i++){
      if (i) moveCursor(out, 0, 1);
      clearLine(out, 0);
    }
    if (drawn > 1) moveCursor(out, 0, 1 - drawn);
    drawn = 0;
    drawnCursor = 0;
  }
  function draw(){
    scheduled = false;
    if (finished) return;
    render();
  }
  // 同一次 data 里的连击合并成一次重绘，避免反复打印和残影。
  function schedule(){
    if (lastText !== state.text){
      lastText = state.text;
      onChange?.(lastText);
    }
    if (scheduled || finished) return;
    scheduled = true;
    queueMicrotask(() => {
      if (!scheduled || finished) return;
      scheduled = false;
      erase();
      render();
    });
  }

  function remember(value){
    if (!Array.isArray(history)) return;
    if (history[history.length - 1] === value) return;
    history.push(value);
    if (history.length > 200) history.splice(0, history.length - 200);
  }
  function detach(){
    input.off('data', decode);
    decoder.off('keypress', onKeypress);
    input.off('end', onEnd);
    out.off('resize', onResize);
    if (!wasFlowing && !input.listenerCount('data')) input.pause?.();
  }
  // 提交后只清理编辑区：服务端会回显消息，这里不再重复打印。
  function finish(value){
    if (finished) return;
    finished = true;
    scheduled = false;
    detach();
    erase();
    write(PASTE_OFF);
    if (typeof value === 'string' && value.trim()) remember(value);
    settle(value);
  }
  function submit(){
    const list = matches();
    // 单独的 / 且没移动选择时交回调用方（原有命令菜单）；否则执行选中项。
    const command = list.length && !list[0].token && (state.text !== '/' || state.selMoved);
    finish(command ? String(selected(list).name) : state.text);
  }

  function complete(){
    const item = selected(matches());
    if (!item) return;
    if (item.token){
      const prefix = state.text.slice(0, item.start) + item.token;
      setText(prefix + state.text.slice(offsetAt(state.cursor)));
      state.cursor = countGraphemes(prefix);
    }else{
      setText(String(item.name));
    }
    state.histIndex = -1;
    schedule();
  }
  function updateSearch(value){
    search = value;
    state.sel = 0;
    schedule();
  }
  function searchKey(str, key){
    const name = key?.name;
    if (name === 'backspace'){
      const last = SEGMENTER.segment(search).containing(search.length - 1);
      return updateSearch(search.slice(0, last?.index ?? 0));
    }
    if (key?.ctrl && name === 'u') return updateSearch('');
    if (name === 'return' || name === 'enter' || name === 'tab'){
      const item = selected(matches());
      if (item){
        search = null;
        setText(item.name);
        state.histIndex = -1;
        state.dismissed = state.text;
        schedule();
      }
      return;
    }
    if (name === 'up' || name === 'down' || (key?.ctrl && name === 'r')){
      const count = matches().length;
      if (count) state.sel = (state.sel + (name === 'up' ? -1 : 1) + count) % count;
      return schedule();
    }
    if (!key?.ctrl && !key?.meta && typeof str === 'string' && str >= ' ') updateSearch(search + str);
  }
  function clearOrExit(){
    if (!state.text) return finish(null);
    state.text = '';
    state.cursor = 0;
    segments.text = null;
    touch();
    schedule();
  }
  function killTo(startIndex){
    const from = offsetAt(startIndex), to = offsetAt(state.cursor);
    if (from >= to) return;
    state.text = state.text.slice(0, from) + state.text.slice(to);
    state.cursor = startIndex;
    segments.text = null;
    touch();
    schedule();
  }
  function cutTo(startIndex){
    const from = offsetAt(state.cursor), to = offsetAt(startIndex);
    if (from >= to) return;
    state.text = state.text.slice(0, from) + state.text.slice(to);
    segments.text = null;
    touch();
    schedule();
  }

  function onKeypress(str, key){
    if (finished) return;
    const name = key?.name;
    // bracketed paste：粘贴块内的换行按换行插入，不触发提交。
    if (name === 'paste-start'){
      pasting = true;
      return;
    }
    if (name === 'paste-end'){
      pasting = false;
      const clean = pasted.replace(/\t/g, '    ').replace(/[\p{Cc}]/gu, c => c === '\r' || c === '\n' ? c : '');
      pasted = '';
      if (search !== null) return updateSearch(search + clean);
      insert(clean);
      schedule();
      return;
    }
    if (pasting){
      if (str) pasted += str;
      return;
    }
    const escape = name === 'escape' && key.sequence === '\x1b';
    const cancel = key?.ctrl && name === 'c' && key.sequence === '\x03';
    if (escape || cancel){
      if (search !== null) return updateSearch(null);
      if (matches().length){
        state.dismissed = state.text;
        return schedule();
      }
      if (onInterrupt) return onInterrupt();
      if (cancel) return clearOrExit();
      return;
    }
    if (search !== null) return searchKey(str, key);
    if (key?.code === '[13;2u' || key?.code === '[27;2;13~'){
      insert('\n');
      schedule();
      return;
    }
    if (key?.ctrl && name !== 'return' && name !== 'enter'){
      if (name === 'r') return updateSearch('');
      if (name === 'l'){
        if (!busy && onClear){ erase(); onClear(); }
        return schedule();
      }
      if (name === 'd'){
        if (!state.text) return finish(null);
        deleteForward();
        return schedule();
      }
      const list = graphemes();
      let start = state.cursor, end = state.cursor;
      if (name === 'w'){
        while (start && /\s/.test(list[start - 1])) start--;
        while (start && !/\s/.test(list[start - 1])) start--;
        return killTo(start);
      }
      while (start && list[start - 1] !== '\n') start--;
      while (end < list.length && list[end] !== '\n') end++;
      if (name === 'u') return killTo(start);
      if (name === 'k') return cutTo(end === state.cursor && end < list.length ? end + 1 : end);
      if (name === 'a') state.cursor = start;
      else if (name === 'e') state.cursor = end;
      else return;
      return schedule();
    }
    if (name === 'return' || name === 'enter'){
      if (key?.meta || key?.shift){
        insert('\n');
        return schedule();
      }
      return submit();
    }
    if (name === 'backspace'){
      backspace();
      return schedule();
    }
    if (name === 'delete'){
      deleteForward();
      return schedule();
    }
    if (name === 'left' || name === 'right'){
      const total = graphemes().length;
      const next = state.cursor + (name === 'left' ? -1 : 1);
      state.cursor = Math.min(Math.max(0, next), total);
      return schedule();
    }
    if (name === 'home' || name === 'end'){
      const {rows, row} = layout();
      state.cursor = name === 'home' ? rows[row].start : rows[row].end;
      return schedule();
    }
    if (name === 'up' || name === 'down'){
      const list = matches();
      if (list.length){
        const step = name === 'up' ? -1 : 1;
        state.sel = (state.sel + step + list.length) % list.length;
        state.selMoved = true;
        return schedule();
      }
      if (moveVertical(name === 'up' ? -1 : 1)) return schedule();
      if (name === 'up' ? historyUp() : historyDown()) return schedule();
      return;
    }
    if (name === 'tab') return complete();
    if (key?.meta || key?.ctrl) return;
    if (typeof str === 'string' && str >= ' ' && str !== '\x7f'){
      insert(str);
      return schedule();
    }
  }
  function onEnd(){
    finish(null);
  }
  function onResize(){
    if (finished) return;
    scheduled = false;
    erase();
    render();
  }
  function close(){
    if (finished) return;
    scheduled = false;
    finish(null);
  }

  // 独立解码器让未决的 Esc 定时器不会触发下一次编辑的中断。
  const decoder = new EventEmitter();
  const decode = chunk => decoder.emit('data', chunk);
  const wasFlowing = input.readableFlowing;
  emitKeypressEvents(decoder, {escapeCodeTimeout: 100});
  decoder.on('keypress', onKeypress);
  input.on('data', decode);
  input.once('end', onEnd);
  out.on('resize', onResize);
  if (typeof input.resume === 'function') input.resume();
  write(PASTE_ON);

  // 首次绘制由调用方 draw() 触发，避免与调用方的重绘重复打印。
  return {result, erase, draw, close, getText: () => state.text};
}
