import {parse} from '@babel/parser';

/** Props of the shell and of every page, agreed before App.tsx, Shell.tsx and the pages are written at the same time. */
export const VIEW_CONTRACT_PATH='frontend/src/lib/view-contract.ts';
export const pagePropsName=(index:number):string=>`Page${index+1}Props`;
export const viewContractNames=(pages:string[]):string[]=>['ShellProps',...pages.map((_,index)=>pagePropsName(index))];

export function viewContractRequest(pages:string[],pagePaths:string[]):string{
 return [
  `Write the TypeScript contract between App.tsx, components/Shell.tsx and the pages. Those files are written at the same time by separate writers who cannot see each other: they see only this file, api.ts and the class list. Whatever is not written here will not fit together.`,
  `Types and comments only: no functions, constants, classes, JSX or default export. Imports may come only from './contracts' and, for ReactNode, from 'react'; always use "import type".`,
  `Export exactly these interfaces: ShellProps for components/Shell.tsx (it wraps the page, so include children: ReactNode, the current view and the navigation callback); ${pages.map((page,index)=>`${pagePropsName(index)} for ${JSON.stringify(page)} (${pagePaths[index].split('/').at(-1)})`).join('; ')}. You may also export the types they use, such as a union of view names.`,
  `Begin with a comment of at most 15 short lines that settles ownership: which state App.tsx owns (current view, selected record, search text, cart or anything else that more than one view needs); which component loads which data; where each create form, edit form, dialog and drawer is rendered and which component calls the API for it; how other views show a change afterwards. For that last point, prefer a refreshToken: number that App.tsx raises after every change and every page reloads on.`,
  `Give every prop a one-line comment: what it holds, or what the receiver does when it is called, including who closes the dialog and who refreshes the data. Every approved page must be reachable from ShellProps navigation or from another page's callback. A page that is a dialog or drawer receives its record or id and an onClose callback. Every prop must be something App.tsx can supply. Use the exact record and id types from contracts.ts. Keep it small: only props that a view really needs.`,
 ].join('\n');
}

export function viewContractIssues(source:string,pages:string[]):string[]{
 const issues:string[]=[],exported=new Set<string>();
 for(const statement of parse(source,{sourceType:'module',plugins:['typescript']}).program.body){
  if(statement.type==='ImportDeclaration'){if(!['./contracts','./contracts.ts','react'].includes(statement.source.value))issues.push(`imports ${statement.source.value}; only ./contracts and react are available`);continue;}
  const declaration=statement.type==='ExportNamedDeclaration'?statement.declaration:statement;
  if(declaration?.type==='TSInterfaceDeclaration'||declaration?.type==='TSTypeAliasDeclaration'){if(statement!==declaration)exported.add(declaration.id.name);continue;}
  if(statement.type==='ExportNamedDeclaration'&&!declaration&&statement.exportKind==='type')continue;
  issues.push('contains something other than types; remove functions, constants and default exports');
 }
 const missing=viewContractNames(pages).filter(name=>!exported.has(name));
 if(missing.length)issues.push(`does not export ${missing.join(', ')}`);
 return [...new Set(issues)];
}
