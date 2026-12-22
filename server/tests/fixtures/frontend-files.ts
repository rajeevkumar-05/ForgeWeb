import {STYLE_CLASS_NAMES} from '../../generation/style-vocabulary.ts';
import {viewContractNames} from '../../generation/view-contract.ts';
import {apiModuleFixture,applicationSchemaFixture,packageManifestFixture} from './application-schema.ts';

/** A minimal file for every path of the staged frontend that keeps all agreements between them. */
export function frontendFileFixture(path:string,pagePaths:string[],productName:string):string{
  const index=pagePaths.indexOf(path);
  if(path==='shared/application-schema.json')return JSON.stringify(applicationSchemaFixture);
  if(path==='package.json')return packageManifestFixture;
  if(path.endsWith('/lib/api.ts'))return apiModuleFixture;
  if(path.endsWith('/lib/view-contract.ts'))return viewContractNames(pagePaths).map(name=>`export interface ${name} { onOpen: () => void }`).join('\n');
  if(path.endsWith('/styles.css'))return `:root{--color-bg:#fff}\n${STYLE_CLASS_NAMES.map(name=>`.${name}{margin:0}`).join('\n')}`;
  if(path.endsWith('/Shell.tsx'))return "import type {ShellProps} from '../lib/view-contract';\nexport default function Shell({onOpen}: ShellProps){return <header className=\"app-header\"><button onClick={onOpen}>Open</button></header>;}";
  if(index>=0)return `import type {Page${index+1}Props} from '../lib/view-contract';\nexport default function View({onOpen}: Page${index+1}Props){return <main className="app-main"><button onClick={onOpen}>Open</button></main>;}`;
  if(path.endsWith('/App.tsx'))return ["import Shell from './components/Shell';",...pagePaths.map((page,item)=>`import View${item+1} from '${page.replace('frontend/src/','./').replace('.tsx','')}';`),`export default function App(){return <><Shell onOpen={()=>undefined}/>${pagePaths.map((_,item)=>`<View${item+1} onOpen={()=>undefined}/>`).join('')}</>;}`].join('\n');
  if(path.endsWith('.tsx'))return "import './styles.css';\nimport App from './App';\nexport const root=<App/>;";
  if(path.endsWith('preview.html'))return `<!doctype html><html><head><style id="app-styles"></style></head><body><header>${productName}</header><main><button data-action="open">Open</button></main><script>document.body.dataset.ready="1"</script></body></html>`;
  return 'fixture';
}
