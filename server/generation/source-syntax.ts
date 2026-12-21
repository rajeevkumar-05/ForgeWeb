import {parse,type ParserPlugin} from '@babel/parser';

type SyntaxFailure=Error&{pos?:number;loc?:{line:number;column:number}};
const plugins=(path:string):ParserPlugin[]=>/\.tsx$/.test(path)?['typescript','jsx']:/\.ts$/.test(path)?['typescript']:['jsx'];
function failure(source:string,path:string):SyntaxFailure|undefined{
  try{parse(source,{sourceType:'module',plugins:plugins(path)});return undefined;}catch(error){return error as SyntaxFailure;}
}

/** The parser's message with the offending line, so a repair knows where to look. */
export function syntaxErrorDetail(error:unknown,source:string):string{
  const {message,loc}=error as SyntaxFailure;
  const line=loc?source.split('\n')[loc.line-1]?.trim().slice(0,160):undefined;
  return `${String(message).slice(0,200)}${line?` at: ${line}`:''}`;
}

/**
 * A model that escapes "\n" once instead of twice in its JSON reply puts a real line break
 * inside a quoted string, which is never valid JavaScript. Each such break is written back
 * as \n, and the result is used only when the whole source then parses.
 */
function healScript(source:string,path:string):string{
  let healed=source;
  for(let step=0;step<40;step++){
    const error=failure(healed,path);
    if(!error)return healed;
    if(!/^Unterminated string constant/.test(error.message)||typeof error.pos!=='number')return source;
    const end=healed.indexOf('\n',error.pos);
    if(end<0)return source;
    const start=healed[end-1]==='\r'?end-1:end;
    healed=`${healed.slice(0,start)}\\n${healed.slice(end+1)}`;
  }
  return source;
}
const INLINE_SCRIPT=/(<script\b(?![^>]*\bsrc\s*=)[^>]*>)([\s\S]*?)(<\/script>)/gi;
const isJavaScript=(tag:string)=>{const type=/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];return !type||/^(?:module|text\/javascript|application\/javascript)$/i.test(type);};

export function healStringLineBreaks(path:string,source:string):string{
  if(/\.[jt]sx?$/.test(path))return healScript(source,path);
  if(path.endsWith('.html'))return source.replace(INLINE_SCRIPT,(whole,open:string,body:string,close:string)=>isJavaScript(open)?open+healScript(body,'inline.js')+close:whole);
  return source;
}

/** Syntax errors in a page's inline scripts, which no compiler step sees. */
export function inlineScriptIssues(path:string,html:string):string[]{
  return [...html.matchAll(INLINE_SCRIPT)].flatMap(([,open,body])=>{
    const error=isJavaScript(open)?failure(body,'inline.js'):undefined;
    return error?[`${path}: inline script could not be parsed. ${syntaxErrorDetail(error,body)}`]:[];
  });
}
