import {parse} from '@babel/parser';

type Node={type?:string;[key:string]:unknown};
type Part={text:string}|{node:Node};
const asNode=(value:unknown):Node=>value&&typeof value==='object'?value as Node:{};
const STYLESHEET='frontend/src/styles.css';

/** Every class name that appears in a selector. Collecting too many only makes the check more lenient. */
export function stylesheetClassNames(css:string):string[]{
  const clean=css.replace(/\/\*[\s\S]*?\*\//g,'').replace(/url\([^)]*\)/gi,'url()').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,'""');
  return [...new Set([...clean.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map(match=>match[1]))];
}

/** Literal text and expressions in the order they are concatenated. */
function parts(node:Node):Part[]{
  if(node.type==='StringLiteral')return [{text:String(node.value??'')}];
  if(node.type==='TemplateLiteral'){
    const quasis=node.quasis as Node[],expressions=node.expressions as Node[];
    return quasis.flatMap((quasi,index):Part[]=>{
      const value=asNode(quasi.value),text={text:String(value.cooked??value.raw??'')};
      return index<expressions.length?[text,{node:expressions[index]}]:[text];
    });
  }
  if(node.type==='BinaryExpression'&&node.operator==='+')return [...parts(asNode(node.left)),...parts(asNode(node.right))];
  return [{node}];
}

/** Whole class names a className expression can produce. Fragments such as `status-${value}` are skipped. */
function classNames(node:Node):string[]{
  switch(node.type){
    case 'StringLiteral':case 'TemplateLiteral':case 'BinaryExpression':{
      if(node.type==='BinaryExpression'&&node.operator!=='+')return [];
      // Empty text at either end is the template's own edge, not a neighbour.
      const sequence=parts(node),names:string[]=[];
      while(sequence.length&&'text' in sequence[0]&&!sequence[0].text)sequence.shift();
      while(sequence.length&&'text' in sequence.at(-1)!&&!(sequence.at(-1) as {text:string}).text)sequence.pop();
      sequence.forEach((part,index)=>{
        const before=sequence[index-1],after=sequence[index+1];
        if('text' in part){
          const tokens=part.text.split(/(\s+)/);
          tokens.forEach((token,position)=>{
            if(!token||/^\s+$/.test(token))return;
            // A token that touches an expression is only part of a class name.
            if(position===0&&before&&'node' in before)return;
            if(position===tokens.length-1&&after&&'node' in after)return;
            names.push(token);
          });
          return;
        }
        const separated=(neighbour:Part|undefined,edge:'start'|'end')=>!neighbour||('text' in neighbour&&(edge==='start'?/\s$/:/^\s/).test(neighbour.text));
        if(separated(before,'start')&&separated(after,'end'))names.push(...classNames(part.node));
      });
      return names;
    }
    case 'ConditionalExpression':return [...classNames(asNode(node.consequent)),...classNames(asNode(node.alternate))];
    case 'LogicalExpression':return node.operator==='&&'?classNames(asNode(node.right)):[...classNames(asNode(node.left)),...classNames(asNode(node.right))];
    case 'ArrayExpression':return (node.elements as Node[]).flatMap(element=>classNames(asNode(element)));
    case 'CallExpression':{
      // [..].join(' ') and [..].filter(Boolean).join(' ')
      const callee=asNode(node.callee),property=asNode(callee.property),separator=asNode((node.arguments as Node[])[0]);
      if(callee.type!=='MemberExpression'||property.name!=='join'||separator.type!=='StringLiteral'||!/^\s+$/.test(String(separator.value)))return [];
      let target=asNode(callee.object);
      while(target.type==='CallExpression'&&asNode(asNode(target.callee).property).name==='filter')target=asNode(asNode(target.callee).object);
      return target.type==='ArrayExpression'?classNames(target):[];
    }
    default:return [];
  }
}

/** Class names a TSX file sets in className attributes. Values only known at run time are not judged. */
export function sourceClassNames(source:string):string[]{
  let ast:unknown;
  try{ast=parse(source,{sourceType:'module',plugins:['typescript','jsx']});}catch{return [];}
  const names=new Set<string>();
  const visit=(value:unknown):void=>{
    if(Array.isArray(value)){value.forEach(visit);return;}
    if(!value||typeof value!=='object')return;
    const node=asNode(value);
    if(node.type==='JSXAttribute'&&asNode(node.name).name==='className'){
      const attribute=asNode(node.value);
      const expression=attribute.type==='JSXExpressionContainer'?asNode(attribute.expression):attribute;
      for(const name of classNames(expression))names.add(name);
    }
    for(const [key,child] of Object.entries(node))if(!['loc','start','end','comments','tokens','extra'].includes(key))visit(child);
  };
  visit(ast);
  return [...names];
}

/** Classes the generated stylesheet defines, or undefined when plain CSS coverage cannot be judged. */
export function definedStylesheetClasses(files:Array<{path:string;content:string}>):string[]|undefined{
  const css=files.find(file=>file.path===STYLESHEET)?.content;
  // Tailwind generates its classes and @import pulls in rules this check cannot see.
  if(css===undefined||/@(?:tailwind|apply|import)\b/.test(css))return undefined;
  return stylesheetClassNames(css);
}

/** One issue when a TSX file uses class names that no generated stylesheet defines. */
export function undefinedClassIssues(files:Array<{path:string;content:string}>,path:string):string[]{
  const file=files.find(item=>item.path===path),defined=definedStylesheetClasses(files);
  if(!file||!path.endsWith('.tsx')||!defined)return [];
  const known=new Set(defined);
  for(const other of files)if(other.path!==STYLESHEET&&other.path.endsWith('.css'))for(const name of stylesheetClassNames(other.content))known.add(name);
  const missing=sourceClassNames(file.content).filter(name=>!known.has(name));
  if(!missing.length)return [];
  const shown=missing.slice(0,40).join(', ')+(missing.length>40?`, and ${missing.length-40} more`:'');
  return [`${path}: className uses ${missing.length} class${missing.length===1?'':'es'} that ${STYLESHEET} does not define: ${shown}. Use only the stylesheet classes listed in the request, or inline styles with its CSS variables`];
}

/**
 * Undefined classes an edit introduces. Classes the project already used are ignored,
 * so a project generated before the class check existed can still be edited.
 */
export function addedUndefinedClassIssues(before:Array<{path:string;content:string}>,after:Array<{path:string;content:string}>,modified:string[]):string[]{
  const defined=definedStylesheetClasses(after);
  if(!defined)return [];
  const known=new Set(defined);
  for(const file of after)if(file.path!==STYLESHEET&&file.path.endsWith('.css'))for(const name of stylesheetClassNames(file.content))known.add(name);
  // A class that had a rule before and lost it in this edit is a new gap, so only undefined ones are excused.
  const definedBefore=new Set(definedStylesheetClasses(before)??[]);
  for(const file of before)if(file.path.endsWith('.tsx'))for(const name of sourceClassNames(file.content))if(!definedBefore.has(name))known.add(name);
  return modified.filter(path=>path.endsWith('.tsx')).flatMap(path=>{
    const missing=sourceClassNames(after.find(file=>file.path===path)?.content??'').filter(name=>!known.has(name));
    return missing.length?[`${path}: the edit adds className values that ${STYLESHEET} does not define: ${missing.slice(0,40).join(', ')}. Use defined classes or add matching rules to ${STYLESHEET}`]:[];
  });
}
