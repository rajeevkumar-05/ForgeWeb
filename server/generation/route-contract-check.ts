import {execPython,pythonTimeoutMs,resolvePythonLauncher} from '../python-launcher.ts';
import type {ApplicationSchema} from './application-schema.ts';

// Static AST inspection only; generated code is never imported or executed here. Each
// route rule mirrors an assertion in schema-workflow-verification.ts, so the violation
// is caught when its file is generated instead of after the whole application is built.
// Anything that cannot be resolved statically (computed paths or prefixes, sub-routers,
// unknown annotations) is not judged: a false rejection would cost a paid retry, and
// the final Docker verification still runs.
const script=String.raw`import ast,json,re,sys
p=json.load(sys.stdin)
models=set(p['models']);routes=p['routes'];query=p.get('query') or {};files={f['path']:f['content'] for f in p['files']};target=p['target']
METHODS={'GET','POST','PUT','PATCH','DELETE'}
TYPE_ALIAS=getattr(ast,'TypeAlias',None)
errors=[]
def parse(path):
    try: return ast.parse(files[path])
    except (SyntaxError,KeyError,ValueError): return None
def const(node):
    return node.value if isinstance(node,ast.Constant) and isinstance(node.value,str) else None
def names(node):
    if isinstance(node,ast.Name): return [node.id]
    if isinstance(node,(ast.Tuple,ast.List)): return [name for item in node.elts for name in names(item)]
    if isinstance(node,ast.Starred): return names(node.value)
    return []
def callee(node):
    func=node.func if isinstance(node,ast.Call) else None
    return func.id if isinstance(func,ast.Name) else func.attr if isinstance(func,ast.Attribute) else ''
tree=parse(target)
if tree is None:
    print('[]');sys.exit(0)

# 1. Canonical model names must stay bound to the generated classes in every backend module.
for node in tree.body:
    targets=node.targets if isinstance(node,ast.Assign) else [node.target] if isinstance(node,(ast.AnnAssign,ast.AugAssign)) else [node.name] if TYPE_ALIAS and isinstance(node,TYPE_ALIAS) else []
    for item in targets:
        for name in names(item):
            reexport=isinstance(node,ast.Assign) and (isinstance(node.value,ast.Attribute) and node.value.attr==name)
            if name in models and not reexport: errors.append(target+':'+str(node.lineno)+': rebinds canonical model name '+name+'; import it from app.schemas.generated_contracts instead')
for node in ast.walk(tree):
    if isinstance(node,(ast.Import,ast.ImportFrom)):
        for alias in node.names:
            if alias.asname in models and alias.asname!=alias.name.split('.')[-1]: errors.append(target+':'+str(node.lineno)+': imports '+alias.name+' as canonical model name '+alias.asname+'; import '+alias.asname+' itself from app.schemas.generated_contracts')

# 2. Canonical routes: path, success status, response model and request body.
classes=set();derived=set()
for path in files:
    parsed=parse(path)
    for node in ast.walk(parsed) if parsed else []:
        if isinstance(node,ast.ClassDef):
            classes.add(node.name)
            # A subclass of a canonical model can produce the same OpenAPI schema; not judged.
            if any((base.id if isinstance(base,ast.Name) else base.attr if isinstance(base,ast.Attribute) else '') in models for base in node.bases): derived.add(node.name)
KNOWN={'dict':'dict','Dict':'dict','Any':'Any','object':'object','str':'str','int':'int','float':'float','bool':'bool','None':'None','list':'list','List':'list','Optional':'Optional','Annotated':'Annotated','Union':'Union'}
def shape(node):
    # Normalized type text when every identifier is known, otherwise None (not judged).
    if node is None: return None
    if isinstance(node,ast.Constant):
        if node.value is None: return 'None'
        return node.value if isinstance(node.value,str) and node.value in models|classes and node.value not in derived else None
    if isinstance(node,(ast.Name,ast.Attribute)):
        name=node.id if isinstance(node,ast.Name) else node.attr
        if name in derived: return None
        return name if name in models|classes else KNOWN.get(name)
    if isinstance(node,ast.Subscript):
        base=shape(node.value);items=node.slice.elts if isinstance(node.slice,ast.Tuple) else [node.slice]
        if base=='Annotated': return shape(items[0])
        inner=[shape(item) for item in items]
        return None if base is None or None in inner else base+'['+','.join(inner)+']'
    if isinstance(node,ast.BinOp) and isinstance(node.op,ast.BitOr):
        left,right=shape(node.left),shape(node.right)
        return None if left is None or right is None else left+'|'+right
    return None
def status_value(node):
    if isinstance(node,ast.Constant) and type(node.value) is int: return node.value
    name=node.id if isinstance(node,ast.Name) else node.attr if isinstance(node,ast.Attribute) else ''
    match=re.match(r'HTTP_(\d{3})(?:_|$)',name)
    return int(match[1]) if match else None
INJECTED={'Depends','Security','Query','Path','Header','Cookie','Form','File'}
SCALAR=re.compile(r'(?:str|int|float|bool)|Optional\[(?:str|int|float|bool)\]|(?:str|int|float|bool)\|None')
def body_shapes(node,path_names):
    # Parameters FastAPI could read as the JSON body: not path parameters, not injected
    # dependencies or query/header/cookie values, not scalar query parameters.
    args=node.args;positional=args.posonlyargs+args.args
    defaults=[None]*(len(positional)-len(args.defaults))+list(args.defaults)
    result=[]
    for arg,default in list(zip(positional,defaults))+list(zip(args.kwonlyargs,args.kw_defaults)):
        annotation=arg.annotation
        metadata=annotation.slice.elts[1:] if isinstance(annotation,ast.Subscript) and isinstance(annotation.slice,ast.Tuple) and shape(annotation.value)=='Annotated' else []
        if arg.arg in path_names or arg.arg in ('self','cls') or callee(default) in INJECTED or any(callee(item) in INJECTED for item in metadata): continue
        kind=shape(annotation)
        if kind and SCALAR.fullmatch(kind): continue
        result.append(kind)
    return result
def query_names(node,rtree,depth=0):
    # Query names a handler accepts, or None when they cannot be known statically: the raw
    # request, a query model, **kwargs, or a filter dependency defined in another module.
    args=node.args;positional=args.posonlyargs+args.args
    if args.kwarg: return None
    defaults=[None]*(len(positional)-len(args.defaults))+list(args.defaults)
    accepted=set()
    for arg,default in list(zip(positional,defaults))+list(zip(args.kwonlyargs,args.kw_defaults)):
        annotation=arg.annotation
        metadata=annotation.slice.elts[1:] if isinstance(annotation,ast.Subscript) and isinstance(annotation.slice,ast.Tuple) and shape(annotation.value)=='Annotated' else []
        name=annotation.id if isinstance(annotation,ast.Name) else annotation.attr if isinstance(annotation,ast.Attribute) else ''
        if name=='Request': return None
        marker=next((item for item in [default,*metadata] if callee(item) in INJECTED),None);kind=callee(marker) if marker is not None else ''
        if kind in ('Depends','Security'):
            target=marker.args[0] if marker.args else next((k.value for k in marker.keywords if k.arg=='dependency'),annotation)
            local=next((item for item in rtree.body if isinstance(item,(ast.FunctionDef,ast.AsyncFunctionDef)) and isinstance(target,ast.Name) and item.name==target.id),None)
            if local is not None and depth<3:
                inner=query_names(local,rtree,depth+1)
                if inner is None: return None
                accepted|=inner
            elif re.search(r'filter|query|param|search|pagin|list',ast.unparse(target) if target is not None else '',re.I): return None
            continue
        if kind=='Query' and shape(annotation.slice.elts[0] if metadata else annotation) in classes|derived|models: return None
        if kind and kind!='Query': continue
        alias=next((k.value for k in marker.keywords if k.arg in ('alias','validation_alias')),None) if kind=='Query' else None
        if alias is not None and const(alias) is None: return None
        accepted.add(const(alias) if alias is not None else arg.arg)
    return accepted
def shadowed_routes(ordered):
    # FastAPI serves the first declared match, so GET /tasks/{id} above GET /tasks/metrics
    # receives 'metrics' as an id. Typed convertors ({id:int}) do not match it; not judged.
    issues=[]
    for index,(method,path) in enumerate(ordered):
        for earlier_method,earlier in ordered[:index]:
            if earlier_method!=method or earlier==path or ':' in earlier or '{' not in earlier: continue
            if re.fullmatch(re.sub(r'\\\{[^{}]+\\\}','[^/{}]+',re.escape(earlier)),path):
                issues.append('routes.py: '+method+' '+path+' is declared after '+method+' '+earlier+', which already matches it; declare '+path+' first');break
    return issues
def declared_routes(rtree):
    prefixes={};declared={};ordered=[];dynamic=False
    for node in ast.walk(rtree):
        if isinstance(node,ast.Assign) and callee(node.value)=='APIRouter':
            options={k.arg:k.value for k in node.value.keywords if k.arg}
            for item in node.targets:
                if isinstance(item,ast.Name): prefixes[item.id]=const(options['prefix']) if 'prefix' in options else ''
    for node in ast.walk(rtree):
        if isinstance(node,ast.Call) and isinstance(node.func,ast.Attribute) and node.func.attr in ('add_api_route','api_route','include_router','add_route'): dynamic=True
        if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)):
            for decorator in node.decorator_list:
                if not (isinstance(decorator,ast.Call) and isinstance(decorator.func,ast.Attribute) and decorator.func.attr.upper() in METHODS): continue
                owner=decorator.func.value.id if isinstance(decorator.func.value,ast.Name) else None
                options={k.arg:k.value for k in decorator.keywords if k.arg}
                path=const(decorator.args[0]) if decorator.args else const(options.get('path'))
                if owner not in prefixes or prefixes[owner] is None or path is None: dynamic=True;continue
                # OpenAPI drops Starlette path convertors: /items/{id:int} is served as /items/{id}.
                full=re.sub(r'\{([A-Za-z_][A-Za-z0-9_]*):[^{}]+\}',r'{\1}',prefixes[owner]+path)
                declared[(decorator.func.attr.upper(),full)]=(node,options);ordered.append((decorator.func.attr.upper(),prefixes[owner]+path))
    return declared,dynamic,ordered
def route_issues(declared,include):
    issues=[];missing=0
    for route in routes:
        method,path=route['method'],route['path']
        found=declared.get((method,path[len(include):])) if path.startswith(include) else None
        if found is None:
            missing+=1
            seen=sorted(include+p for m,p in declared if m==method)
            issues.append('routes.py: canonical route '+method+' '+path+' is not declared'+(' (found '+', '.join(method+' '+p for p in seen[:6])+')' if seen else '')+'; use exactly this path and its path-parameter names')
            continue
        node,options=found
        if 'responses' not in options:
            actual=status_value(options['status_code']) if 'status_code' in options else 200
            if actual is not None and actual!=route['successStatus']: issues.append('routes.py: '+method+' '+path+' must declare status_code='+str(route['successStatus'])+', not '+str(actual))
        if route.get('responseModel'):
            model=route['responseModel'];want='list['+model+']' if route.get('responseArray') else model
            expression=options['response_model'] if 'response_model' in options else node.returns
            if expression is None or isinstance(expression,ast.Constant) and expression.value is None: issues.append('routes.py: '+method+' '+path+' must declare response_model='+want+' from app.schemas.generated_contracts')
            else:
                actual=shape(expression)
                if actual is not None and actual!=want: issues.append('routes.py: '+method+' '+path+' declares response model '+ast.unparse(expression)+'; the canonical response is '+want+' from app.schemas.generated_contracts')
        if route.get('requestModel'):
            model=route['requestModel'];shapes=body_shapes(node,set(re.findall(r'\{([A-Za-z_][A-Za-z0-9_]*)\}',path)))
            if model not in shapes:
                wrong=[s for s in shapes if s is not None and (s in models|classes or s.split('[')[0] in ('dict','Any','object'))]
                if wrong: issues.append('routes.py: '+method+' '+path+' takes the request body as '+wrong[0]+'; annotate it '+model+' from app.schemas.generated_contracts')
                elif None not in shapes: issues.append('routes.py: '+method+' '+path+' must take the request body as a parameter annotated '+model+' from app.schemas.generated_contracts')
        wanted=query.get(method+' '+path) or []
        accepted=query_names(node,routes_tree) if wanted else None
        ignored=[name for name in wanted if name not in accepted] if accepted is not None else []
        if ignored: issues.append('routes.py: '+method+' '+path+' ignores the query parameter(s) '+', '.join(ignored)+' that the frontend sends; declare each one under exactly that name (or with Query(alias=...)) and apply it')
    return issues,missing
routes_tree=parse('backend/app/api/routes.py')
if routes and routes_tree and target in ('backend/app/api/routes.py','backend/app/main.py'):
    declared,dynamic,ordered=declared_routes(routes_tree)
    if not dynamic:
        # main.py is generated after routes.py; judge routes.py with whichever include
        # prefix ('' or '/api') serves the most canonical paths, then hold main.py to it.
        options={include:route_issues(declared,include) for include in ('','/api')}
        best=min(options,key=lambda include:(options[include][1],include!=''))
        if target=='backend/app/api/routes.py': errors+=options[best][0]+shadowed_routes(ordered)
        else:
            includes=set()
            for node in ast.walk(tree):
                if isinstance(node,ast.Call) and isinstance(node.func,ast.Attribute) and node.func.attr=='include_router':
                    keywords={k.arg:k.value for k in node.keywords if k.arg}
                    includes.add(const(keywords['prefix']) if 'prefix' in keywords else '')
            if not includes: errors.append('main.py: include the router from app.api.routes with app.include_router(...); without it no canonical route is served')
            elif len(includes)==1 and None not in includes:
                include=includes.pop()
                if include not in options: options[include]=route_issues(declared,include)
                if options[include][1] and not options[best][1]: errors.append('main.py: include_router prefix '+repr(include)+' does not serve the canonical paths; include the router with prefix '+repr(best))
print(json.dumps(errors))`;

/**
 * Canonical-schema violations in one generated backend file, judged together with the
 * files accepted before it. Returns [] when the checker cannot run; the final
 * verification remains authoritative.
 */
export function backendContractIssues(target:string,files:Array<{path:string;content:string}>,schema:Pick<ApplicationSchema,'models'|'routes'>|undefined,query?:Record<string,string[]>):Promise<string[]>{
 if(!schema||!target.endsWith('.py'))return Promise.resolve([]);
 const payload=JSON.stringify({target,models:Object.keys(schema.models),routes:schema.routes,query,files:files.filter(file=>file.path.endsWith('.py')).map(({path,content})=>({path,content}))});
 return new Promise(resolve=>{
  let launcher;try{launcher=resolvePythonLauncher();}catch{resolve([]);return;}
  const child=execPython(['-I','-S','-c',script],{windowsHide:true,timeout:pythonTimeoutMs(launcher,10000),maxBuffer:256000},(error,stdout)=>{
   if(error){console.warn('Backend contract check could not run; the final verification still applies.');resolve([]);return;}
   try{const issues:unknown=JSON.parse(stdout);resolve(Array.isArray(issues)&&issues.every(item=>typeof item==='string')?issues:[]);}catch{resolve([]);}
  },launcher);
  child.stdin?.on('error',()=>{});child.stdin?.end(payload);
 });
}
