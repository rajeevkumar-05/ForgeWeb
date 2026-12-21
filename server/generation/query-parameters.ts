import {parse} from '@babel/parser';
import type {ApplicationSchema} from './application-schema.ts';

type Node={type?:string;[key:string]:unknown};
const asNode=(value:unknown):Node=>value&&typeof value==='object'?value as Node:{};
const children=(node:Node):Node[]=>Object.entries(node).flatMap(([key,value])=>['loc','start','end','comments','tokens','extra'].includes(key)?[]:Array.isArray(value)?value.map(asNode):value&&typeof value==='object'?[asNode(value)]:[]);
const isFunction=(node:Node)=>/^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod)$/.test(node.type??'');
const keyOf=(member:Node):string|undefined=>{const key=asNode(member.key??member.property);return member.computed?(key.type==='StringLiteral'?String(key.value):undefined):key.type==='Identifier'?String(key.name):key.type==='StringLiteral'?String(key.value):undefined;};

/** Names an expression passed as the query argument can contain, looking up one local variable. */
function queryNames(expression:Node,scope:Node):string[]{
  switch(expression.type){
    case 'ObjectExpression':return (expression.properties as Node[]).flatMap(property=>property.type==='SpreadElement'?queryNames(asNode(property.argument),scope):keyOf(property)??[]);
    case 'ConditionalExpression':return [...queryNames(asNode(expression.consequent),scope),...queryNames(asNode(expression.alternate),scope)];
    case 'LogicalExpression':return [...queryNames(asNode(expression.left),scope),...queryNames(asNode(expression.right),scope)];
    case 'TSAsExpression':case 'TSSatisfiesExpression':case 'TSNonNullExpression':return queryNames(asNode(expression.expression),scope);
    case 'Identifier':{
      const names:string[]=[];
      const visit=(node:Node):void=>{
        if(node.type==='VariableDeclarator'&&asNode(node.id).name===expression.name&&asNode(node.init).type!=='Identifier')names.push(...queryNames(asNode(node.init),scope));
        if(node.type==='AssignmentExpression'){const target=asNode(node.left);if(target.type==='MemberExpression'&&asNode(target.object).type==='Identifier'&&asNode(target.object).name===expression.name)names.push(...[keyOf(target)??[]].flat());}
        children(node).forEach(visit);
      };
      visit(scope);return names;
    }
    default:return [];
  }
}

/**
 * Query parameter names the generated frontend sends, per canonical route. The schema
 * covers paths and bodies only, so without this the two sides can pick different names
 * (?q= against query) and FastAPI silently ignores the unknown one.
 */
export function frontendQueryParameters(files:Array<{path:string;content:string}>,schema:Pick<ApplicationSchema,'routes'>|undefined):Record<string,string[]>{
  const found=new Map<string,Set<string>>();
  for(const file of schema?files:[]){
    if(!/^frontend\/src\/.*\.tsx?$/.test(file.path)||file.path==='frontend/src/lib/contracts.ts'||!file.content.includes('contractRoute'))continue;
    let ast:unknown;
    try{ast=parse(file.content,{sourceType:'module',plugins:file.path.endsWith('.tsx')?['typescript','jsx']:['typescript']});}catch{continue;}
    const visit=(node:Node,scope:Node):void=>{
      const current=isFunction(node)?node:scope;
      if(node.type==='CallExpression'){
        const index=/^contractRoute(\d+)$/.exec(String(asNode(node.callee).name??''))?.[1],route=index===undefined?undefined:schema!.routes[Number(index)];
        const names=route?queryNames(asNode((node.arguments as Node[])[2]),current).filter(name=>/^[A-Za-z_][\w-]{0,60}$/.test(name)):[];
        if(route&&names.length){const key=`${route.method} ${route.path}`;const set=found.get(key)??new Set<string>();names.forEach(name=>set.add(name));found.set(key,set);}
      }
      children(node).forEach(child=>visit(child,current));
    };
    const program=asNode(asNode(ast).program);visit(program,program);
  }
  return Object.fromEntries([...found].map(([route,names])=>[route,[...names]]));
}
