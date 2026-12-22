import test from 'node:test';import assert from 'node:assert/strict';
import {validatePythonModuleLinks} from '../python-validation.ts';
import type {GeneratedFile} from '../domain.ts';
const SERVICE=`import threading
class Base:
    def shared(self): return 1
class ApplicationService(Base):
    limit = 5
    def __init__(self, repo=None):
        self.repo = repo
    def list_items(self): return [self.shared(), self.limit, self.repo]
class Open:
    def __getattr__(self, name): return name
class Unknown(threading.Thread):
    pass
application_service = ApplicationService()
open_service = Open()
unknown_service = Unknown()
`;
const check=async(files:Record<string,string>)=>{
 const all={'backend/app/services/application_service.py':SERVICE,...files};
 const result=await validatePythonModuleLinks(Object.entries(all).map(([path,content])=>({path,content,digest:'',requirementIds:[]})) as GeneratedFile[]);
 return result.status==='passed'?[]:result.evidence.split('; ');
};
const main=(body:string)=>check({'backend/app/main.py':body});

test('a call to a function that another generated file does not have is found without running the app',async()=>{
 const [invented,missing,parameter,module,own]=await Promise.all([
  // The ClassTrack build: main.py was written beside the service and invented this function.
  main('from app.services.application_service import application_service\ndef start():\n    application_service.ensure_seed_data()\n'),
  main('from app.services.application_service import create_app\n'),
  main('from app.services.application_service import ApplicationService, application_service\ndef read(service: ApplicationService = application_service):\n    return service.find_items()\n'),
  main('from app.services import application_service\nvalue = application_service.build()\n'),
  check({'backend/app/services/application_service.py':SERVICE.replace('self.shared()','self.missing_helper()')}),
 ]);
 assert.equal(invented.length,1);assert.match(invented[0],/^backend\/app\/main\.py:3: application_service has no attribute ensure_seed_data\. ApplicationService has only: .*list_items/);
 assert.match(missing.join(),/does not define create_app/);assert.match(parameter.join(),/service has no attribute find_items/);
 assert.match(module.join(),/application_service has no attribute build/);assert.match(own.join(),/self has no attribute missing_helper/);
});

test('names that cannot be known from the source are never reported',async()=>{
 const results=await Promise.all([
  main('from app.services.application_service import application_service as svc, open_service, unknown_service\nprint(svc.list_items(), svc.shared(), svc.limit, svc.repo, svc.__class__, open_service.anything(), unknown_service.start())\n'),
  main('from app.services.application_service import application_service\ndef use(application_service):\n    return application_service.other()\n'),
  main('from app.services.application_service import application_service\napplication_service = object()\napplication_service.other\n'),
  main('from app.services import application_service\nprint(application_service.application_service.list_items())\n'),
  // A file that is still to be written is only a placeholder.
  check({'backend/app/services/application_service.py':'pass\n','backend/app/main.py':'from app.services.application_service import application_service\napplication_service.start()\n'}),
  check({'backend/app/models/domain.py':'try:\n    from enum import StrEnum\nexcept ImportError:\n    StrEnum = str\nif True:\n    LIMIT = 3\nA, B = 1, 2\n','backend/app/main.py':'from app.models.domain import StrEnum, LIMIT, A, B\n'}),
 ]);
 assert.deepEqual(results,results.map(()=>[]));
});
