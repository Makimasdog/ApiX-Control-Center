// 按终端显示列折行。样式在折行后添加，避免拆开 ANSI 序列。
const graphemes=new Intl.Segmenter('zh',{granularity:'grapheme'});
function spans(text,style=''){
  const result=[];
  let offset=0;
  for(const match of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)){
    if(match.index>offset)result.push([style,text.slice(offset,match.index)]);
    if(match[1])result.push(['1;36',match[1]]);
    else if(match[2])result.push(['1;35',match[2]]);
    else result.push(['4;36',match[3]],['90',` (${match[4]})`]);
    offset=match.index+match[0].length;
  }
  if(offset<text.length)result.push([style,text.slice(offset)]);
  return result;
}

function splitRow(text){
  const parts=[];
  let field='',code=false;
  for(const c of text.trim().replace(/^\||(?<!\\)\|$/g,'')){
    if(c==='`')code=!code;
    if(c==='|'&&field.endsWith('\\'))field=field.slice(0,-1)+'|';
    else if(c==='|'&&!code){parts.push(field.trim());field='';}
    else field+=c;
  }
  return [...parts,field.trim()];
}

export function transcript({paint,cells,width}){
  const w=Math.max(6,width()-1);
  const dim=s=>paint('90',s);
  const measured=new Map();
  const wrap=(parts,limit)=>{
    const lines=[];
    let line='',used=0;
    for(const [style,value] of parts){
      let run='';
      const flush=()=>{if(run)line+=style?paint(style,run):run;run='';};
      for(const {segment} of graphemes.segment(value)){
        let size=measured.get(segment);
        if(size===undefined){size=cells(segment);measured.set(segment,size);}
        if(used+size>limit&&used){flush();lines.push(line);line='';used=0;}
        run+=segment;used+=size;
      }
      flush();
    }
    lines.push(line);
    return lines;
  };
  function table(rows,rules){
    const count=rules.length;
    const parsed=rows.map((row,i)=>row.map(text=>spans(text,i?'':'1;33')));
    const available=w-3*count-1;
    if(available<5*count){
      const lines=[];
      for(const row of parsed.slice(1)){
        if(lines.length)lines.push(dim('─'.repeat(w)));
        row.forEach((cell,i)=>lines.push(...wrap([...parsed[0][i],['90','  '],...cell],w)));
      }
      return lines.length?lines:wrap(spans(rows[0].join(' / ')),w);
    }
    const desired=rules.map((_,i)=>parsed.reduce((n,r)=>Math.max(n,cells(r[i].map(x=>x[1]).join(''))),1));
    const widths=desired.map(n=>Math.min(5,n));
    let spare=available-widths.reduce((a,b)=>a+b,0);
    while(spare>0){
      const i=widths.findIndex((n,k)=>n<desired[k]);
      if(i<0)break;
      for(let j=i;j<count&&spare;j++)if(widths[j]<desired[j]){widths[j]++;spare--;}
    }
    const rule=(l,m,r)=>dim(l+widths.map(n=>'─'.repeat(n+2)).join(m)+r);
    const lines=[rule('┌','┬','┐')];
    parsed.forEach((row,i)=>{
      const cols=row.map((cell,k)=>wrap(cell,widths[k]));
      for(let j=0;j<Math.max(...cols.map(c=>c.length));j++){
        const fields=cols.map((col,k)=>{
          const value=col[j]||'',space=widths[k]-cells(value);
          const left=rules[k].endsWith(':')?(rules[k].startsWith(':')?Math.floor(space/2):space):0;
          return ' '.repeat(left+1)+value+' '.repeat(space-left+1);
        });
        lines.push(dim('│')+fields.join(dim('│'))+dim('│'));
      }
      if(!i&&parsed.length>1)lines.push(rule('├','┼','┤'));
    });
    return [...lines,rule('└','┴','┘')];
  }
  // 预览从完整行的边界续排。最后一行仍可能变成表格分隔行或追加到上一张表。
  let checkpoint;
  return (text,limit)=>{
    const source=text.replaceAll('\t','    ').split('\n');
    if(checkpoint&&(limit!==checkpoint.limit||!text.startsWith(checkpoint.text)))checkpoint=undefined;
    const lines=checkpoint?.lines.slice()??[];
    let fence=checkpoint?.fence??'',start=checkpoint?.index??0;
    for(let i=start;i<source.length;i++){
      if(limit&&i<source.length-1)checkpoint={text,limit,index:i,fence,lines:lines.slice(-limit)};
      const s=source[i],mark=s.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if(fence){
        if(mark&&mark[1][0]===fence[0]&&mark[1].length>=fence.length&&!mark[2].trim()){fence='';lines.push(dim('╰──'));}
        else lines.push(...wrap([['',s]],w-2).map(t=>dim('│ ')+t));
        continue;
      }
      if(mark){fence=mark[1];lines.push(...wrap([['90','╭─ '+mark[2].trim()]],w));continue;}
      if(!s.trim()){if(lines.length&&lines.at(-1))lines.push('');continue;}
      if(s.includes('|')&&source[i+1]?.includes('|')){
        const rules=splitRow(source[i+1]),head=splitRow(s);
        if(rules.length>1&&rules.length===head.length&&rules.every(t=>/^:?-{2,}:?$/.test(t))){
          const rows=[head];i++;
          while(source[i+1]?.includes('|')){
            const row=splitRow(source[i+1]);if(row.length!==head.length)break;
            rows.push(row);i++;
          }
          lines.push(...table(rows,rules));continue;
        }
      }
      const heading=s.match(/^ {0,3}(#{1,6})\s+(.+)/);
      if(heading){
        if(lines.length&&lines.at(-1))lines.push('');
        lines.push(...wrap(spans(heading[2],heading[1].length<3?'1;35':'1;33'),w));continue;
      }
      const item=s.match(/^(\s*)([-+*]|\d+[.)])\s+(.+)/);
      const quote=s.match(/^\s*>\s?(.*)/);
      if(item||quote){
        const prefix=item?item[1]+(item[2].length===1?'•':item[2])+' ':'│ ';
        const n=cells(prefix);
        if(n<=w-2){
          const body=spans(item?item[3]:quote[1],quote?'3;90':'');
          lines.push(...wrap(body,w-n).map((t,j)=>(j&&!quote?' '.repeat(n):paint(quote?'90':'36',prefix))+t));continue;
        }
      }
      lines.push(...wrap(spans(s),w));
    }
    if(limit)return lines.slice(-limit).map(s=>s?' '+s:'');
    return lines.map(s=>s?' '+s:'').join('\n');
  };
}
