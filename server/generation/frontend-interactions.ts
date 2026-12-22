import {parse} from '@babel/parser';
import {syntaxErrorDetail} from './source-syntax.ts';

type Node = {type?:string;[key:string]:unknown};
function node(value:unknown):Node { return value && typeof value==='object' ? value as Node : {}; }
function attribute(element:Node,name:string):Node|undefined {
  return (element.attributes as Node[]??[]).find(attr=>node(attr.name).name===name);
}
function literal(attr:Node|undefined):unknown {
  if(!attr)return undefined;
  if(attr.value===null)return true;
  const value=node(attr.value);
  return value.type==='JSXExpressionContainer'?node(value.expression).value:value.value;
}
function handler(element:Node,name:string):boolean {
  const attr=attribute(element,name);
  if(!attr)return false;
  const expression=node(node(attr.value).expression);
  if(expression.type==='NullLiteral'||expression.type==='BooleanLiteral')return false;
  const body=node(expression.body);
  return !(body.type==='BlockStatement' && Array.isArray(body.body) && body.body.length===0);
}

/** A comparable value for an id or form attribute, for literals and simple expressions. */
function reference(attr:Node|undefined,source:string):string {
  const value=literal(attr);
  if(typeof value==='string')return value.trim();
  const expression=node(node(attr?.value).expression);
  return typeof expression.start==='number'&&typeof expression.end==='number'?'expression:'+source.slice(expression.start,expression.end).replace(/\s/g,''):'';
}
/** A form that does something when submitted: React onSubmit, or an action function. */
function submits(form:Node):boolean {
  const action=node(node(attribute(form,'action')?.value).expression);
  return handler(form,'onSubmit')||['Identifier','MemberExpression','ArrowFunctionExpression'].includes(action.type??'')&&handler(form,'action');
}
/** Where and what the control is, so a retry can fix that one instead of guessing. */
function location(opening:Node,source:string):string {
  const line=node(node(opening.loc).start).line;
  return ` (line ${line}: ${source.slice(opening.start as number,opening.end as number).replace(/\s+/g,' ').slice(0,140)})`;
}

// Static evidence only: browser/API tests must still establish working behavior.
export function frontendInteractionIssues(files:Array<{path:string;content:string}>):string[]{
  if(files.some(file=>!file||typeof file.path!=='string'||typeof file.content!=='string'))return ['Frontend source contains an invalid file record'];
  const issues:string[]=[];
  for(const file of files.filter(file=>file.path.endsWith('.tsx'))){
    let ast:unknown;
    try { ast=parse(file.content,{sourceType:'module',plugins:['typescript','jsx']}); }
    catch(error) { issues.push(`${file.path}: frontend JSX could not be parsed. ${syntaxErrorDetail(error,file.content)}`); continue; }
    // <button form="edit-form"> submits that form from anywhere in the page, for example a drawer footer.
    const forms=new Map<string,Node>();
    const collect=(value:unknown):void=>{
      if(Array.isArray(value)){value.forEach(collect);return;}
      if(!value||typeof value!=='object')return;
      const current=node(value);
      if(current.type==='JSXOpeningElement'&&node(current.name).name==='form'){const key=reference(attribute(current,'id'),file.content);if(key)forms.set(key,current);}
      for(const [key,child] of Object.entries(current))if(!['loc','start','end','comments','tokens'].includes(key))collect(child);
    };
    collect(ast);
    function visit(value:unknown,ancestors:Node[]):void {
      if(Array.isArray(value)){for(const child of value)visit(child,ancestors);return;}
      if(!value||typeof value!=='object')return;
      const current=node(value);
      let next=ancestors;
      if(current.type==='JSXElement'){
        const opening=node(current.openingElement);
        const name=node(opening.name).name;
        const form=[...ancestors].reverse().find(parent=>node(parent.name).name==='form');
        const owner=attribute(opening,'form')?forms.get(reference(attribute(opening,'form'),file.content)):form;
        const submitted=Boolean(owner&&submits(owner));
        // With {...props} the handler may come from the caller, so nothing can be said here.
        const spread=(opening.attributes as Node[]??[]).some(attr=>attr.type==='JSXSpreadAttribute');
        const delegated=attribute(opening,'data-action')&&ancestors.some(parent=>handler(parent,'onClick'));
        const disabled=literal(attribute(opening,'disabled'))===true;
        if(name==='a'&&['#',''].includes(String(literal(attribute(opening,'href'))))&&!handler(opening,'onClick')&&!delegated)issues.push(`${file.path}: anchor has a placeholder destination and no click action`);
        if(!disabled&&!spread&&name==='button'){
          const type=literal(attribute(opening,'type'));
          const submit=submitted&&(type===undefined||type==='submit');
          const reset=type==='reset'&&Boolean(owner&&handler(owner,'onReset'));
          const pressed=['onClick','onPointerDown','onPointerUp','onMouseDown','onMouseUp'].some(event=>handler(opening,event));
          if(!submit&&!reset&&!delegated&&!pressed&&!attribute(opening,'formAction')&&!attribute(opening,'popoverTarget'))issues.push(`${file.path}: button has no click or form action${location(opening,file.content)}`);
        }
        if(!disabled&&!spread&&name==='select'&&!handler(opening,'onChange')&&!handler(opening,'onInput')&&!(submitted&&(attribute(opening,'name')||attribute(opening,'ref')))&&!ancestors.some(parent=>handler(parent,'onChange')))issues.push(`${file.path}: select has no change handler${location(opening,file.content)}`);
        next=[...ancestors,opening];
      }
      for(const [key,child] of Object.entries(current))if(!['loc','start','end','comments','tokens'].includes(key))visit(child,next);
    }
    visit(ast,[]);
  }
  return [...new Set(issues)];
}
