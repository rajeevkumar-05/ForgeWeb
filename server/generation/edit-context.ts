import type {GeneratedFile} from '../domain.ts';
import {buildCodeMap} from '../project-code-map.ts';
import {graphifySources,type GraphifySnapshot} from '../project-graphify.ts';

/** Total source characters sent with one AI edit or edit repair. */
export const EDIT_CONTEXT_CHARACTERS=120_000;
const MAX_FILES=12;
const PREVIEW='frontend/preview.html';
const NAMED_PATH=/(?:frontend|backend|shared)\/[\w/.-]+\.(?:tsx?|jsx?|py|css|html|json)/g;
const VISUAL=/colou?r|style|design|layout|font|background|responsive|mobile|\b(?:fits?|overflow\w*|cut off|too (?:wide|narrow|big|small)|wider|narrower|width|align\w*|spacing|desktop)\b/i;
// Parts of the page frame, which every staged build keeps in one component.
const FRAME=/\b(?:side ?bar|nav(?:igation|bar)?|top ?bar|header|footer|menu)\b/i;
const SHELL='frontend/src/components/Shell.tsx',ROUTES='backend/app/api/routes.py';
// Prompt words that say nothing about where a change belongs.
const STOP_WORDS=new Set('the and for with from into onto that this these those then than when where which while will would should could can must also each every all any some its our your their them they are was were has have had not but via per add make please let new change update modify set turn use put allow want need'.split(' '));
// In a visual request these describe the change, not its location; the stylesheet is added by rule.
const VISUAL_TERMS=new Set('color colour background font style styling layout design responsive mobile dark light theme spacing padding margin border size bold red blue green yellow orange purple pink black white gray grey cream teal'.split(' '));
const BACKEND_WORDS=/\b(?:backend|server|fastapi|python)\b/i,FRONTEND_WORDS=/\b(?:frontend|react|ui|page|screen|button|side ?bar|nav(?:bar|igation)?|header|footer|menu|modal|dialog|drawer|dashboard|css|styles?|browser)\b/i;
// Language keywords: `export default` must not make every module match "CSV export".
const KEYWORDS=new Set('export import default const let var function return from class def interface type async await extends implements new this self true false null none undefined void'.split(' '));

const stem=(word:string)=>word.length>4&&word.endsWith('ies')?`${word.slice(0,-3)}y`:word.length>3&&word.endsWith('s')&&!word.endsWith('ss')?word.slice(0,-1):word;
/** Identifier words: `TaskList`, `task_list` and `taskLists` all give task and list. Keywords are skipped in source only. */
function words(text:string,source=true):string[]{
  const result:string[]=[];
  for(const identifier of text.match(/[A-Za-z]+/g)??[]){
    if(source&&KEYWORDS.has(identifier))continue;
    for(const part of identifier.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g)??[])if(part.length>=3)result.push(stem(part.toLowerCase()));
  }
  return result;
}
const isFrontend=(path:string)=>path.startsWith('frontend/')&&path!==PREVIEW;
const isBackend=(path:string)=>path.startsWith('backend/');

/** Project files an editor's reply names that it was not sent whole. */
export function missingContextPaths(files:GeneratedFile[],message:string,sent:{snippets:Array<{path:string;content:string}>}):string[]{
  const whole=new Set(sent.snippets.filter(snippet=>files.find(file=>file.path===snippet.path)?.content===snippet.content).map(snippet=>snippet.path));
  const known=new Set(graphifySources(files).map(file=>file.path));
  return [...new Set(message.match(NAMED_PATH)??[])].filter(path=>known.has(path)&&!whole.has(path));
}

/**
 * Files ranked by prompt words (rarer words weigh more; words in the file's path weigh
 * extra), then the top file's code-map neighbours. The stylesheet leads visual requests.
 * `required` are the files sent even when they must be shortened.
 */
function selectForSentence(sources:GeneratedFile[],prompt:string):{ordered:GeneratedFile[];required:GeneratedFile[]}{
  const visual=VISUAL.test(prompt);
  const terms=[...new Set(words(prompt,false).filter(word=>!STOP_WORDS.has(word)&&!(visual&&VISUAL_TERMS.has(word))))];
  // A prompt that names only one layer leaves out the other (shared contracts stay in).
  const backend=BACKEND_WORDS.test(prompt),frontend=FRONTEND_WORDS.test(prompt);
  const excluded=backend!==frontend?(backend?'frontend/':'backend/'):undefined;
  const allowed=(file:GeneratedFile)=>!(excluded&&file.path.startsWith(excluded));
  // The preview repeats every visible text, so it would match everything; it is added by rule instead.
  const scored=sources.filter(file=>file.path!==PREVIEW&&allowed(file));
  const counts=new Map(scored.map(file=>{const tally=new Map<string,number>();for(const word of words(file.content))tally.set(word,(tally.get(word)??0)+1);return [file.path,tally];}));
  // Folder names count too, so "backend" or "pages" in a prompt points at that layer.
  const names=new Map(scored.map(file=>[file.path,new Set(words(file.path.replace(/\.\w+$/,'')))]));
  const weight=new Map(terms.map(term=>[term,Math.log((scored.length+1)/(scored.filter(file=>counts.get(file.path)!.has(term)||names.get(file.path)!.has(term)).length+1))]));
  const score=(file:GeneratedFile)=>terms.reduce((sum,term)=>sum+weight.get(term)!*(Math.log(1+(counts.get(file.path)!.get(term)??0))+(names.get(file.path)!.has(term)?2:0)),0);
  const ranked=scored.map(file=>({file,score:score(file)})).filter(item=>item.score>0).sort((a,b)=>b.score-a.score||a.file.path.localeCompare(b.file.path));
  // Weak matches (under half the best score) are mostly shared vocabulary such as the product's entity name.
  const seeds=ranked.filter(item=>item.score>=ranked[0]?.score/2).map(item=>item.file);
  // Visual requests usually change the stylesheet, so it comes first.
  const styles=visual?sources.filter(file=>file.path.endsWith('.css')):[];
  // With no matching word, the React entry and the files it imports are the best guess.
  const primary=seeds[0]??styles[0]??sources.find(file=>allowed(file)&&/^frontend\/src\/App\.[jt]sx$/.test(file.path));
  if(!primary)return {ordered:[],required:[]};
  // A request that names both layers needs both: the route module, where they meet, when
  // the best match is on the frontend side, otherwise the best frontend match.
  const other=backend&&frontend?(!isBackend(primary.path)?sources.find(file=>file.path===ROUTES):undefined)??seeds.find(file=>isBackend(file.path)!==isBackend(primary.path))??ranked.find(item=>isBackend(item.file.path)!==isBackend(primary.path))?.file:undefined;
  const frame=excluded!=='frontend/'&&FRAME.test(prompt)?sources.filter(file=>file.path===SHELL):[];
  const first=[...new Set([...styles,...frame,primary,...(other?[other]:[])])];
  const links=buildCodeMap({projectId:'',versionId:'',versionNumber:0,files:sources}).links.filter(link=>link.kind==='inferred');
  const byPath=new Map(sources.map(file=>[file.path,file]));
  const around=[primary,...(other?[other]:[])].map(file=>`file:${file.path}`);
  const neighbours=around.flatMap(id=>[...links.filter(link=>link.source===id).map(link=>link.target),...links.filter(link=>link.target===id).map(link=>link.source)]).map(id=>byPath.get(id.slice(5))).filter((file):file is GeneratedFile=>Boolean(file)&&allowed(file!));
  return {ordered:[...new Set([...first,...neighbours,...seeds])],required:first};
}

/**
 * A prompt can ask for several things ("Fix the search. Make the button fit."). Each
 * sentence gets its own selection and the results are interleaved, so one request
 * cannot crowd out the files another one needs.
 */
function staticSelection(sources:GeneratedFile[],prompt:string):{ordered:GeneratedFile[];required:GeneratedFile[]}{
  const sentences=prompt.split(/(?<=[.!?])\s+|\n+|;\s+/).map(sentence=>sentence.trim()).filter(sentence=>words(sentence,false).some(word=>!STOP_WORDS.has(word))).slice(0,5);
  if(sentences.length<2)return selectForSentence(sources,prompt);
  const selections=sentences.map(sentence=>selectForSentence(sources,sentence)).filter(selection=>selection.ordered.length);
  const required=[...new Set(selections.flatMap(selection=>selection.required))],ordered=new Set(required);
  for(let index=0;index<Math.max(0,...selections.map(selection=>selection.ordered.length));index++)for(const selection of selections)if(selection.ordered[index])ordered.add(selection.ordered[index]);
  return {ordered:[...ordered],required};
}

/** The existing Graphify selection: symbols matching prompt words and their linked symbols. */
function graphSelection(sources:GeneratedFile[],prompt:string,graph:Pick<GraphifySnapshot,'nodesData'|'linksData'>):GeneratedFile[]{
  const terms=prompt.toLowerCase().match(/[a-z]{3,}/g)??[];
  const ids=new Set(graph.nodesData.filter(node=>terms.some(term=>`${node.label} ${node.source_file}`.toLowerCase().includes(term))).map(node=>node.id));
  for(const link of graph.linksData)if(ids.has(link.source)||ids.has(link.target)){ids.add(link.source);ids.add(link.target);if(ids.size>100)break;}
  const paths=new Set(graph.nodesData.filter(node=>ids.has(node.id)).map(node=>node.source_file!));
  if(VISUAL.test(prompt))for(const file of sources)if(/\.(css|tsx|html)$/.test(file.path))paths.add(file.path);
  return sources.filter(file=>paths.has(file.path));
}

/**
 * Source sent with an AI edit. Files named in the prompt take priority; otherwise the
 * Graphify index is used when it is ready, then static matching. Files are sent whole,
 * within EDIT_CONTEXT_CHARACTERS. The preview is added whenever a frontend file is
 * selected, because an accepted frontend edit must also change it.
 */
export function selectEditContext(files:GeneratedFile[],prompt:string,graph?:Pick<GraphifySnapshot,'nodesData'|'linksData'>,budget=EDIT_CONTEXT_CHARACTERS):{paths:string[];snippets:Array<{path:string;content:string}>;characters:number}{
  const sources=graphifySources(files),byPath=new Map(sources.map(file=>[file.path,file]));
  const named=[...new Set(prompt.match(NAMED_PATH)??[])].map(path=>byPath.get(path)).filter((file):file is GeneratedFile=>Boolean(file));
  const graphed=!named.length&&graph?graphSelection(sources,prompt,graph):[];
  const selection=named.length?{ordered:named,required:named.slice(0,1)}:graphed.length?{ordered:graphed,required:graphed.slice(0,1)}:staticSelection(sources,prompt);
  const ordered=selection.ordered.length?[...selection.ordered]:[...sources];
  const preview=byPath.get(PREVIEW),first=ordered.find(file=>isFrontend(file.path));
  if(preview&&first&&!ordered.includes(preview))ordered.splice(ordered.indexOf(first)+1,0,preview);
  // Required files (the best match and a needed preview) are sent even when they must be
  // shortened; other files are sent whole or not at all. Space is kept for the preview until it is added.
  const required=new Set([ordered[0],...selection.required,...(first&&preview?[preview]:[])]);
  const reserve=first&&preview?Math.min(preview.content.length,Math.floor(budget/2)):0;
  let remaining=budget,previewAdded=false;const snippets:Array<{path:string;content:string}>=[];
  for(const file of ordered){
    if(snippets.length>=MAX_FILES)break;
    const available=remaining-(reserve&&!previewAdded&&file!==preview?reserve:0);
    const content=file.content.length<=available?file.content:required.has(file)&&available>0?file.content.slice(0,available):undefined;
    if(content===undefined)continue;
    snippets.push({path:file.path,content});remaining-=content.length;if(file===preview)previewAdded=true;
  }
  return {paths:snippets.map(snippet=>snippet.path),snippets,characters:budget-remaining};
}
