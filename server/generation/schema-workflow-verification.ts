// Run in a fresh, network-disabled Python process before generated tests can seed its database.
export const schemaWorkflowVerification = String.raw`import os,json,re,sys,subprocess,threading,math,time,sqlite3
from datetime import datetime,timezone
from pathlib import Path
from urllib.parse import urlsplit,quote
DATABASE='/tmp/forgeweb-independent-workflows.sqlite3'
os.environ['APP_DATABASE_PATH']=DATABASE
path=Path('/app/shared/application-schema.json')
if not path.exists():
    print('FORGEWEB_SCHEMA_WORKFLOWS '+json.dumps({'status':'legacy-unavailable','limitations':'No canonical schema; independent workflow verification was not performed.'}))
    sys.exit(0)
schema=json.loads(path.read_text())
assert schema.get('version')=='1' and schema.get('routes') and schema.get('workflows'),'Invalid canonical workflow contract'
from app.main import app
from app.schemas import generated_contracts as models
from fastapi.testclient import TestClient
actual=app.openapi()
components=actual.get('components',{}).get('schemas',{})
def normalized(value,definitions,seen=frozenset()):
    if isinstance(value,list): return [normalized(v,definitions,seen) for v in value]
    if not isinstance(value,dict): return value
    if '$ref' in value:
        name=value['$ref'].split('/')[-1]
        if name in seen: return {'recursiveRef':name}
        assert name in definitions,'Unresolved route schema reference'
        return normalized(definitions[name],definitions,seen|{name})
    # "default": null on an optional field is redundant: optionality comes from
    # "required" and nullability from the type. FastAPI's OpenAPI omits it where
    # Pydantic includes it, so it is ignored on both sides.
    result={}
    for key,item in value.items():
        if key in ('title','description','examples','example','$defs') or (key=='default' and item is None): continue
        # Keys inside "properties" are field names, not schema metadata: a field
        # called "title" or "description" must still be compared.
        result[key]={name:normalized(field,definitions,seen) for name,field in item.items()} if key=='properties' and isinstance(item,dict) else normalized(item,definitions,seen)
    return result
def shown(value,limit=500):
    text=json.dumps(value,ensure_ascii=False,default=str)
    return text if len(text)<=limit else text[:limit]+' (shortened)'
def differences(found,expected,at=''):
    if found==expected: return []
    if isinstance(found,dict) and isinstance(expected,dict):
        lines=[]
        for key in sorted(set(found)|set(expected),key=str):
            place=at+'/'+str(key)
            if key not in expected: lines.append(place+' is not in the contract')
            elif key not in found: lines.append(place+' is missing; the contract has '+shown(expected[key],120))
            else: lines+=differences(found[key],expected[key],place)
        return lines
    return [at+' is '+shown(found,120)+'; the contract has '+shown(expected,120)]
def model_problem(kind,route,declared,expected):
    if declared is None: return kind+' model disagrees with canonical binding: '+route['path']+'. '+route['method']+' '+route['path']+' declares no '+kind.lower()+' model'
    lines=differences(normalized(declared,components),expected)
    return kind+' model disagrees with canonical binding: '+route['path']+'. '+route['method']+' '+route['path']+': '+'; '.join(lines[:6]) if lines else None
def expected_schema(name,array=False):
    model=getattr(models,name)
    definition=model.model_json_schema()
    result=normalized(definition,definition.get('$defs',{}))
    return {'type':'array','items':result} if array else result
def body_schema(operation):
    return operation.get('content',{}).get('application/json',{}).get('schema')
routes=schema['routes']
problems=[]
for route in routes:
    operation=actual.get('paths',{}).get(route['path'],{}).get(route['method'].lower())
    if operation is None:
        problems.append('Canonical route/method missing: '+route['method']+' '+route['path']);continue
    if route.get('requestModel'): problems.append(model_problem('Request',route,body_schema(operation.get('requestBody',{})),expected_schema(route['requestModel'])))
    response=operation.get('responses',{}).get(str(route['successStatus']))
    if response is None: problems.append('Canonical success status missing: '+route['path']+'. '+route['method']+' '+route['path']+' must declare status_code='+str(route['successStatus']))
    elif route.get('responseModel'): problems.append(model_problem('Response',route,body_schema(response),expected_schema(route['responseModel'],route.get('responseArray',False))))
problems=[problem for problem in problems if problem]
assert not problems,'\n'.join(problems[:6])
def pointer(value,path):
    if path=='': return True,value
    try:
        for part in path[1:].split('/'):
            part=part.replace('~1','/').replace('~0','~')
            if isinstance(value,list):
                if not re.fullmatch(r'0|[1-9][0-9]*',part): return False,None
                value=value[int(part)]
            else: value=value[part]
        return True,value
    except (KeyError,IndexError,TypeError,ValueError): return False,None
def substitute(value,variables):
    if isinstance(value,list): return [substitute(item,variables) for item in value]
    if isinstance(value,dict): return {key:substitute(item,variables) for key,item in value.items()}
    if not isinstance(value,str): return value
    exact=re.fullmatch(r'\{\{([A-Za-z][A-Za-z0-9_]*)\}\}',value)
    if exact:
        assert exact[1] in variables,'Workflow variable not captured'
        return variables[exact[1]]
    def replace(match):
        assert match[1] in variables,'Workflow variable not captured'
        return str(variables[match[1]])
    return re.sub(r'\{\{([A-Za-z][A-Za-z0-9_]*)\}\}',replace,value)
def matching_route(method,path):
    pathname=urlsplit(path).path
    # Fewest parameters first: /api/tasks/metrics is its own route, not /api/tasks/{id}.
    for route in sorted(routes,key=lambda item:item['path'].count('{')):
        pattern=re.sub(r'\\\{[^{}]+\\\}',r'[^/]+',re.escape(route['path']))
        if route['method']==method and re.fullmatch(pattern,pathname): return route
    raise AssertionError('Workflow targets an undeclared route')
def instant(text):
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}.*',text): return None
    try: moment=datetime.fromisoformat(text.replace('Z','+00:00'))
    except ValueError: return None
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)
def equal_json(left,right):
    if type(left) in (int,float) and type(right) in (int,float): return left==right or math.isclose(left,right,rel_tol=1e-9,abs_tol=1e-9)
    if type(left)!=type(right): return False
    if isinstance(left,list): return len(left)==len(right) and all(equal_json(a,b) for a,b in zip(left,right))
    if isinstance(left,dict): return left.keys()==right.keys() and all(equal_json(left[key],right[key]) for key in left)
    # The same moment can be written as ...Z or ...+00:00.
    return left==right or isinstance(left,str) and instant(left) is not None and instant(left)==instant(right)
def same_except_moving(saved,live,again):
    # A value that also changes between two reads of the running application (a clock) is no saved data.
    if equal_json(live,again): return equal_json(saved,live)
    if isinstance(live,dict) and isinstance(again,dict) and isinstance(saved,dict): return live.keys()==saved.keys() and all(same_except_moving(saved[key],live[key],again.get(key)) for key in live)
    if isinstance(live,list) and isinstance(again,list) and isinstance(saved,list): return len(live)==len(saved)==len(again) and all(same_except_moving(*items) for items in zip(saved,live,again))
    return True
# Every read after a change is repeated by a new process that has never run the application.
# The helper loads only third-party libraries once and forks for each read; each child then
# imports the application from its source, so nothing it answers can come from memory.
restart_helper="""import sys,json,os,traceback
import fastapi,pydantic
from fastapi.testclient import TestClient
for line in sys.stdin:
    payload=json.loads(line)
    sys.stdout.flush()
    child=os.fork()
    if child==0:
        code=1
        try:
            assert not any(name=='app' or name.startswith('app.') for name in sys.modules),'Application is already loaded'
            from app.main import app
            with TestClient(app) as client:
                response=client.get(payload['path'],cookies=payload['cookies'])
                print('FORGEWEB_RESTART_READ '+json.dumps({'status':response.status_code,'body':response.json() if response.content else None}))
            code=0
        except BaseException: traceback.print_exc()
        finally:
            sys.stdout.flush();sys.stderr.flush();os._exit(code)
    _,status=os.waitpid(child,0)
    print('FORGEWEB_RESTART_DONE '+str(os.waitstatus_to_exitcode(status)),flush=True)
"""
restart=subprocess.Popen([sys.executable,'-c',restart_helper],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
def restart_read(target,cookies):
    # A read that never answers ends the helper after 30 seconds, as a failed check.
    timer=threading.Timer(30,restart.kill);timer.start()
    try:
        restart.stdin.write(json.dumps({'path':target,'cookies':cookies})+'\n');restart.stdin.flush()
        found=None
        while True:
            line=restart.stdout.readline()
            assert line,'Restart persistence probe failed'
            if line.startswith('FORGEWEB_RESTART_READ '): found=json.loads(line[len('FORGEWEB_RESTART_READ '):])
            if line.startswith('FORGEWEB_RESTART_DONE '):
                assert line.split()[1]=='0','Restart persistence probe failed'
                assert found is not None,'Restart persistence probe returned no evidence'
                return found
    finally: timer.cancel()
def answer(response):
    try: return response.json() if response.content else None
    except ValueError: return response.text
def saved_after_restart(client,target,live):
    durable=restart_read(target,dict(client.cookies))
    if equal_json(durable['body'],live): return durable,True
    # Clocks are often written in whole seconds.
    time.sleep(1.1)
    return durable,same_except_moving(durable['body'],live,answer(client.get(target)))
def run_workflow(client,workflow,mutated=False):
    result={'covered':set(),'steps':0,'assertions':0,'samples':{},'reads':0,'mutated':mutated,'failures':[]}
    failures=result['failures'];variables={};total=len(workflow['steps'])
    assert total,'Empty independent workflow'
    for number,step in enumerate(workflow['steps'],1):
        target=substitute(step['path'],variables)
        assert target.startswith('/api/') and not target.startswith('//') and not urlsplit(target).netloc,'Unsafe workflow URL'
        route=matching_route(step['method'],target)
        body=substitute(step.get('body'),variables)
        place=step['method']+' '+target+' (step '+str(number)+' of '+str(total)+' in the API scenario "'+workflow['name']+'"'+(', request body '+shown(body) if 'body' in step else '')+')'
        try: response=client.request(step['method'],target,**({'json':body} if 'body' in step else {}))
        except Exception as error:
            error.add_note('Raised while answering '+place+'.');raise
        value=answer(response);status=str(response.status_code)
        if response.status_code!=step['expectedStatus']:
            # The later steps build on this one, so only this one is reported.
            failures.append('Independent workflow status failed: '+workflow['name']+' '+step['method']+' '+route['path']+'. '+place+' must answer HTTP '+str(step['expectedStatus'])+', but it answered HTTP '+status+' with '+shown(value)+'.')
            return result
        durable=None
        if step['method']=='GET' and result['mutated']:
            durable=restart_read(target,dict(client.cookies))
            if durable['status']!=response.status_code:
                failures.append('Restart persistence status differs from live response: '+place+' answered HTTP '+status+', but HTTP '+str(durable['status'])+' after the application was restarted. The data must be saved in SQLite, not in memory.')
                durable=None
            elif not step['assertions'] and not equal_json(durable['body'],value) and not saved_after_restart(client,target,value)[1]:
                failures.append('Restart persistence response differs: '+place+' answered '+shown(value)+', but '+shown(durable['body'])+' after the application was restarted.')
            result['reads']+=1
        if 200<=response.status_code<300:
            result['covered'].add((route['method'],route['path']))
            if route.get('requestModel') and step['method'] in ('POST','PUT','PATCH'):
                result['samples'][(route['method'],route['path'])]=(route,target,body)
            if route.get('responseModel'):
                model=getattr(models,route['responseModel'])
                try:
                    if route.get('responseArray'):
                        assert isinstance(value,list),'Expected response array'
                        for item in value: model.model_validate(item)
                    else: model.model_validate(value)
                except Exception as error: failures.append('Response does not match the contract model '+route['responseModel']+': '+place+' answered '+shown(value)+'. '+re.sub(r'\s+',' ',str(error))[:400])
        for assertion in step['assertions']:
            exists,found=pointer(value,assertion['pointer'])
            wanted=None if 'exists' in assertion else substitute(assertion['equals'],variables)
            result['assertions']+=1
            if 'exists' in assertion:
                if exists!=assertion['exists']: failures.append('Independent existence assertion failed: '+assertion['pointer']+'. '+place+' answered HTTP '+status+' with '+shown(value)+'. The contract says that the response field at JSON pointer '+assertion['pointer']+(' must' if assertion['exists'] else ' must not')+' exist.');continue
            elif not (exists and equal_json(found,wanted)):
                failures.append('Independent value assertion failed: '+assertion['pointer']+'. '+place+' answered HTTP '+status+' with '+shown(value)+'. The contract shared/application-schema.json says that the response field at JSON pointer '+assertion['pointer']+' must be '+shown(wanted)+', but '+('it is '+shown(found) if exists else 'the response has no such field')+'.');continue
            if durable is not None:
                persisted,persisted_value=pointer(durable['body'],assertion['pointer'])
                if (persisted!=assertion['exists']) if 'exists' in assertion else not (persisted and equal_json(persisted_value,wanted)):
                    failures.append('Restart persistence value assertion failed: '+assertion['pointer']+'. '+place+' is right while the application runs, but after a restart it answers '+shown(durable['body'])+'. The data must be saved in SQLite, not in memory.')
        for name,location in step.get('capture',{}).items():
            exists,found=pointer(value,location)
            if not exists or name in variables:
                failures.append('Invalid workflow capture: '+place+' answered '+shown(value)+', which has no field at JSON pointer '+location+'.')
                return result
            variables[name]=found
        result['steps']+=1
        if step['method'] in ('POST','PUT','PATCH','DELETE') and 200<=response.status_code<300: result['mutated']=True
    return result
def attempt(client,workflow,mutated):
    try: return run_workflow(client,workflow,mutated),None
    except Exception as error: return None,error
def saved_state():
    if not os.path.exists(DATABASE): return None
    copy=sqlite3.connect(':memory:');source=sqlite3.connect(DATABASE)
    try: source.backup(copy)
    finally: source.close()
    return copy
def return_to(copy):
    if copy is None or not os.path.exists(DATABASE): return
    target=sqlite3.connect(DATABASE)
    try: copy.backup(target)
    finally: target.close()
covered=set();steps=0;assertions=0;mutation_samples={};negative_checks=0;durability_checks=0;mutated=False;failures=[]
with TestClient(app) as client:
    beginning=saved_state()
    for index,workflow in enumerate(schema['workflows']):
        result,error=attempt(client,workflow,mutated)
        # Scenarios are independent. One that only fails because of an earlier scenario's
        # records (a count, a first list entry) is repeated on the data the application started with.
        if index and (error or result['failures']):
            return_to(beginning);client.cookies.clear()
            result,error=attempt(client,workflow,False)
        if error:
            for failure in failures[:3]: error.add_note(failure)
            raise error
        failures+=result['failures'];covered|=result['covered'];steps+=result['steps'];assertions+=result['assertions']
        durability_checks+=result['reads'];mutation_samples.update(result['samples']);mutated=mutated or result['mutated']
    assert not failures,'\n'.join(failures[:6])
    for route,target,body in mutation_samples.values():
        assert isinstance(body,dict),'Canonical mutation model requires an object body'
        invalid=[]
        for field,rules in schema['models'][route['requestModel']]['fields'].items():
            def changed(value,reason):
                result=json.loads(json.dumps(body));result[field]=value;invalid.append((result,field+' '+reason))
            if rules.get('required',True):
                result=json.loads(json.dumps(body));result.pop(field,None);invalid.append((result,field+' is required but missing'))
            if not rules.get('nullable',False): changed(None,'must not be null')
            if rules.get('enum'):
                if rules['type']=='string': changed('__FORGEWEB_INVALID_ENUM__','is not one of the allowed values')
                elif rules['type'] in ('integer','number'): changed(max(rules['enum'])+1,'is not one of the allowed values')
            if 'minimum' in rules: changed(rules['minimum']-1,'is below the minimum')
            if 'maximum' in rules: changed(rules['maximum']+1,'is above the maximum')
            if rules.get('minLength',0)>0: changed('','is too short')
            if 'maxLength' in rules: changed('x'*(rules['maxLength']+1),'is too long')
            if rules.get('format'): changed('not-a-valid-'+rules['format'],'has the wrong format')
        result=json.loads(json.dumps(body));result['__unexpected_field__']=True;invalid.append((result,'__unexpected_field__ is not in the contract'))
        for payload,reason in invalid[:100]:
            place=route['method']+' '+route['path']
            try: response=client.request(route['method'],target,json=payload)
            except Exception as error:
                error.add_note('Raised while answering '+place+' with an invalid request body ('+reason+'), which must be refused with HTTP 422.');raise
            if response.status_code!=422: failures.append('Canonical invalid input was not rejected: '+place+'. The request body '+shown(payload,300)+' is invalid ('+reason+') and must be refused with HTTP 422, but the answer was HTTP '+str(response.status_code)+' with '+shown(answer(response),200)+'.')
            negative_checks+=1
    assert not failures,'\n'.join(failures[:5])
    readable=[route['path'] for route in routes if route['method']=='GET' and '{' not in route['path']]
    # A scenario may end without a read after its last change; the lists are read here instead.
    if mutated and not durability_checks:
        for target in readable:
            response=client.get(target)
            if response.status_code>=300: continue
            durable,same=saved_after_restart(client,target,answer(response))
            assert durable['status']==response.status_code and same,'Restart persistence response differs: GET '+target+' answered '+shown(answer(response))+', but '+shown(durable['body'])+' after the application was restarted.'
            durability_checks+=1
assert all((route['method'],route['path']) in covered for route in routes),'Independent workflows do not successfully cover all declared routes'
assert assertions>0,'Independent workflows contain no value assertions'
restart.stdin.close();restart.wait(timeout=30)
if mutated and readable: assert durability_checks>0,'No independent persisted read was executed after mutation'
print('FORGEWEB_SCHEMA_WORKFLOWS '+json.dumps({'status':'passed','workflows':len(schema['workflows']),'steps':steps,'assertions':assertions,'negativeChecks':negative_checks,'restartReads':durability_checks,'routesCovered':len(covered),'limitations':'Executed schema API scenarios and process-restart reads; browser journeys and unmodeled business rules still need separate evidence.'}))
`;
