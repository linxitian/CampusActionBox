"""Canonical contract generator. Product releases are not named; technical protocol metadata retained."""
import json
from pathlib import Path
p=Path(__file__).resolve().parent
D={}
def obj(props,required=None):return {'type':'object','properties':props,'required':list(props) if required is None else required,'additionalProperties':False}
def arr(x):return {'type':'array','items':x}
def ref(n):return {'$ref':'#/components/schemas/'+n}
def en(*x):return {'type':'string','enum':list(x)}
def nul(x):return {'anyOf':[x,{'type':'null'}]}
def integer(a,b=None):return {'type':'integer','minimum':a,**({'maximum':b} if b is not None else {})}
S={'type':'string','minLength':1}; ID={'type':'string','minLength':1,'maxLength':128}; T={'type':'string','format':'date-time'}; DATE={'type':'string','format':'date'}; I=integer(0); POS=integer(1); B={'type':'boolean'}; TXT={'type':'string'}; MIN=integer(0,1440); SCORE=integer(0,100)
D['Interval']=obj({'startAt':T,'endAt':T})
D['SessionPolicy']=obj({'splittable':B,'minMinutes':POS,'preferredMinutes':POS,'maxMinutes':POS})
D['Item']=obj(dict(id=ID,kind=en('COURSE','FIXED','FLEXIBLE','PROJECT'),title=S,description=TXT,location=nul(TXT),relatedCourseId=nul(ID),status=en('PENDING','IN_PROGRESS','COMPLETED','CANCELLED','ARCHIVED'),deadlineAt=nul(T),estimatedMinutes=nul(I),remainingMinutes=nul(I),priority=SCORE,prioritySource=en('AUTO','USER'),sessionPolicy=ref('SessionPolicy'),revision=I))
D['Step']=obj(dict(id=ID,itemId=ID,title=S,description=TXT,estimatedMinutes=POS,remainingMinutes=I,status=en('PENDING','IN_PROGRESS','COMPLETED','CANCELLED'),deadlineAt=nul(T),sessionPolicy=ref('SessionPolicy'),revision=I))
D['Dependency']=obj(dict(predecessorId=ID,successorId=ID))
D['Block']=obj(dict(id=ID,itemId=ID,stepId=nul(ID),startAt=T,endAt=T,mobility=en('IMMUTABLE','MOVABLE','LOCKED'),source=en('AI','USER','COURSE'),status=en('ACTIVE','INVALIDATED','COMPLETED','CANCELLED','BLOCKED'),revision=I))
D['CourseRule']=obj(dict(id=ID,itemId=ID,semesterId=ID,weekday=integer(1,7),startPeriod=POS,endPeriod=POS,weeks={'type':'array','items':integer(1,53),'minItems':1,'uniqueItems':True},teacher=nul(TXT),location=nul(TXT),revision=I))
D['CourseException']=obj(dict(id=ID,ruleId=ID,originalLocalDate=DATE,action=en('CANCEL','MOVE'),startAt=nul(T),endAt=nul(T),location=nul(TXT),revision=I))
D['Period']=obj(dict(periodNo=POS,startMinute=MIN,endMinute=MIN))
D['Semester']=obj(dict(id=ID,name=S,week1Monday=DATE,timezone=S,weekCount=integer(1,53),periods=arr(ref('Period'))))
D['AvailabilityRule']=obj(dict(weekday=nul(integer(1,7)),localDate=nul(DATE),startMinute=MIN,endMinute=MIN,kind=en('AVAILABLE','PROTECTED','PREFERRED'),weight=SCORE,reason=TXT))
D['Preferences']=obj(dict(timezone=S,rules=arr(ref('AvailabilityRule')),maxDailyTaskMinutes=POS,breakMinutes=I,minSessionMinutes=POS,preferredSessionMinutes=POS,preserveExistingPlans=B))
D['Snapshot']=obj(dict(revision=I,now=T,horizonEnd=T,preferences=ref('Preferences'),items=arr(ref('Item')),steps=arr(ref('Step')),dependencies=arr(ref('Dependency')),blocks=arr(ref('Block')),semesters=arr(ref('Semester')),courseRules=arr(ref('CourseRule')),courseExceptions=arr(ref('CourseException'))))
D['Ambiguity']=obj(dict(targetId=nul(ID),field=S,message=S,blocking=B))
D['Unscheduled']=obj(dict(itemId=ID,stepId=nul(ID),remainingMinutes=I,reason=en('NO_WINDOW','DEADLINE_PASSED','DEPENDENCY','DAILY_LIMIT','LOCK_CONFLICT','OUTSIDE_HORIZON','SOLVER_LIMIT','MISSING_DATA')))
D['CreateBlock']=obj(dict(op={'const':'CREATE_BLOCK'},block=ref('Block')))
D['MoveBlock']=obj(dict(op={'const':'MOVE_BLOCK'},blockId=ID,expectedRevision=I,startAt=T,endAt=T))
D['RemoveBlock']=obj(dict(op={'const':'REMOVE_BLOCK'},blockId=ID,expectedRevision=I))
D['ScheduleOperation']={'oneOf':[ref(x) for x in ['CreateBlock','MoveBlock','RemoveBlock']]}
D['PlanRequest']=obj(dict(requestId=ID,baseRevision=I,reason=en('INITIAL','TASK_COMPLETED','TASK_REOPENED','STEP_COMPLETED','ITEM_CHANGED','COURSE_CHANGED','FIXED_CHANGED','PREFERENCE_CHANGED','EXPIRED','APP_RESUMED','MANUAL'),snapshot=ref('Snapshot'),affectedItemIds=arr(ID)))
D['PlanResult']=obj(dict(requestId=ID,baseRevision=I,solverStatus=en('OPTIMAL','FEASIBLE','FALLBACK','UNKNOWN','INFEASIBLE'),operations=arr(ref('ScheduleOperation')),unscheduled=arr(ref('Unscheduled')),explanation=TXT,warnings=arr(TXT)))
for n in ['Item','Step','Block','CourseRule','CourseException']:
 op='UPSERT_'+''.join(('_'+c if c.isupper() else c) for c in n).lstrip('_').upper()
 D['Upsert'+n]=obj(dict(op={'const':op},value=ref(n),expectedRevision=nul(I)))
D['DeleteDraftObject']=obj(dict(op={'const':'DELETE_OBJECT'},targetType=en('ITEM','STEP','BLOCK','COURSE_RULE','COURSE_EXCEPTION'),targetId=ID,expectedRevision=I))
D['DraftOperation']={'oneOf':[ref('Upsert'+x) for x in ['Item','Step','Block','CourseRule','CourseException']]+[ref('DeleteDraftObject')]}
D['Draft']=obj(dict(id=ID,baseRevision=I,draftRevision=POS,operations=arr(ref('DraftOperation')),dependencies=arr(ref('Dependency')),dependencyReplaceItemIds=arr(ID),ambiguities=arr(ref('Ambiguity')),plan=nul(ref('PlanResult')),summary=TXT))
D['TextInput']=obj(dict(requestId=ID,text=S,referenceAt=nul(T),snapshot=ref('Snapshot')))
D['ImportMultipart']=obj(dict(requestId=ID,text=TXT,referenceAt=TXT,snapshot={'type':'string','description':'Serialized Snapshot JSON'},images={'type':'array','minItems':1,'maxItems':5,'items':{'type':'string','format':'binary'}}),['requestId','snapshot','images'])
D['RefineRequest']=obj(dict(requestId=ID,draft=ref('Draft'),instruction=S,snapshot=ref('Snapshot')))
D['BreakdownRequest']=obj(dict(requestId=ID,item=ref('Item'),preferences=ref('Preferences')))
D['BreakdownResult']=obj(dict(steps=arr(ref('Step')),dependencies=arr(ref('Dependency')),warnings=arr(TXT)))
D['EstimateRequest']=obj(dict(requestId=ID,title=S,description=TXT,userEstimateMinutes=nul(POS),historicalRatios=arr({'type':'number','exclusiveMinimum':0})))
D['EstimateResult']=obj(dict(optimisticMinutes=POS,likelyMinutes=POS,pessimisticMinutes=POS,estimatedMinutes=POS,method=en('PERT','USER','PERT_CALIBRATED'),warnings=arr(TXT)))
D['PreferenceRequest']=obj(dict(requestId=ID,text=S,current=ref('Preferences')))
D['PreferenceResult']=obj(dict(proposed=ref('Preferences'),ambiguities=arr(ref('Ambiguity'))))
D['ValidateRequest']=obj(dict(snapshot=ref('Snapshot'),result=ref('PlanResult')))
D['ValidationResult']=obj(dict(valid=B,errors=arr(TXT)))
D['Error']=obj(dict(requestId=ID,code=S,message=S,retryable=B,details=arr(TXT)))
D['Health']=obj(dict(status=en('ok')))
D['Capabilities']=obj(dict(contractVersion=S,vision=B,text=B,solver=B,maxImages=POS,maxImageBytes=POS,maxHorizonDays=POS))
# Optional fields preserve every original fixture. Do not overload deadlines as start times
# or persist an instruction scoped to one preview as a permanent preference.
def extend(name, **props):
    D[name]['properties'].update(props)

for target in ['Item', 'Step']:
    extend(target, earliestStartAt=nul(T), executionWindows=arr(ref('Interval')))
# Partial facts are confirmed separately from timed blocks and bound course rules.
# A missing clock, date or period never requires a sentinel date or an invented term.
D['PendingCourse']=obj(dict(id=ID,semesterId=nul(ID),weekday=nul(integer(1,7)),
    startPeriod=nul(integer(1,99)),endPeriod=nul(integer(1,99)),
    weeks={'type':'array','items':integer(1,53),'uniqueItems':True,'maxItems':53},
    parity=nul(en('odd','even','all')),teacher=nul(TXT),location=nul(TXT)))
D['PendingTime']=obj(dict(localDate=nul(DATE),startMinute=nul(integer(0,1439)),endMinute=nul(MIN),
    minutes=nul(integer(1,1440)),relativeDay=nul({'type':'string','maxLength':32})))
D['CalendarHint']=obj(dict(id=ID,name=S,week1Monday=nul(DATE),timezone=S,weekCount=nul(integer(1,53)),
    periods={'type':'array','items':ref('Period'),'maxItems':99}))
extend('Item', reminderMinutes=nul(integer(-1, 43200)), importance=SCORE,
       pendingCourses={'type':'array','items':ref('PendingCourse'),'maxItems':99}, pendingTime=nul(ref('PendingTime')))
extend('Snapshot', pendingCalendars=arr(ref('CalendarHint')))
D['ChatTurn']=obj(dict(user={'type':'string','minLength':1,'maxLength':2000},
    assistant={'type':'string','minLength':1,'maxLength':1200}))
HISTORY={'type':'array','items':ref('ChatTurn'),'maxItems':12}
extend('Draft', calendar=ref('CalendarHint'), inferredWeekCount=B, planDeferred=B,
       conversation=HISTORY, wholePlan=B, planItemId=ID, replyOnly=B)
extend('PreferenceRequest', conversation=HISTORY, referenceAt=T)
extend('PreferenceResult', conversation=HISTORY)
extend('Preferences', bufferMinutes=integer(0, 180), maxSessionMinutes=integer(1, 1440),
       defaultSplittable=B)
D['DailyUsage']=obj(dict(localDate=DATE, minutes=integer(0, 1440)))
extend('Snapshot', dailyUsage=arr(ref('DailyUsage')))
D['CourseChangeHint']=obj(dict(action=en('MOVE','CANCEL'), originalLocalDate=nul(DATE), startAt=nul(T), endAt=nul(T), location=nul(TXT)))
extend('Ambiguity', proposedValue=TXT, courseChange=ref('CourseChangeHint'))
extend('Draft', temporaryPreferences=nul(ref('Preferences')), notices=arr(TXT), autoEstimateItemIds=arr(ID))
extend('PlanResult', horizonDays=integer(1,30), replanMode=en('ASSISTED','RULES','DEVICE'))
extend('ValidateRequest', affectedItemIds=arr(ID))
api={'openapi':'3.1.0','info':{'title':'CampusActionBox Compute API','version':'development','description':'Local-first; server returns proposals only.'},'servers':[{'url':'/api/v1','description':'Configure actual endpoint locally'}],'paths':{},'components':{'schemas':D,'securitySchemes':{'BearerAuth':{'type':'http','scheme':'bearer'}}},'security':[{'BearerAuth':[]}]}
def endpoint(path,op,req,res,ctype='application/json',method='post',public=False):
 o={'operationId':op,'responses':{'200':{'description':'Success','content':{'application/json':{'schema':ref(res)}}}}}
 if req:o['requestBody']={'required':True,'content':{ctype:{'schema':ref(req)}}}
 if public:o['security']=[]
 else:
  for code,desc in [('400','Invalid input'),('401','Unauthorized'),('409','Version mismatch'),('413','Payload too large'),('422','Domain validation failure'),('429','Rate limited'),('502','Provider failure'),('503','Unavailable'),('504','Timeout')]:o['responses'][code]={'description':desc,'content':{'application/json':{'schema':ref('Error')}}}
 api['paths'].setdefault(path,{})[method]=o
endpoint('/health','health',None,'Health',method='get',public=True)
endpoint('/capabilities','capabilities',None,'Capabilities',method='get')
endpoint('/ai/recognize/text','recognizeText','TextInput','Draft')
endpoint('/ai/recognize/image','recognizeImage','ImportMultipart','Draft','multipart/form-data')
endpoint('/ai/recognize/mixed','recognizeMixed','ImportMultipart','Draft','multipart/form-data')
endpoint('/ai/import/analyze','analyzeImport','TextInput','Draft')
api['paths']['/ai/import/analyze']['post']['requestBody']['content']['multipart/form-data']={'schema':ref('ImportMultipart')}
endpoint('/ai/task/breakdown','breakdown','BreakdownRequest','BreakdownResult')
endpoint('/ai/task/estimate','estimate','EstimateRequest','EstimateResult')
endpoint('/ai/draft/refine','refineDraft','RefineRequest','Draft')
# Standard JSON remains the default. Streaming clients explicitly opt in via Accept.
api['paths']['/ai/import/analyze']['post']['responses']['200']['content']['application/x-ndjson']={
    'schema':{'type':'string','description':'UTF-8 JSON objects separated by LF. Zero or more stage frames followed by one result or error.'},
    'x-ndjson-frame-schema':{'oneOf':[
        obj(dict(type=en('stage'),stage=en('RECOGNIZING','UNDERSTANDING','ORGANIZING','PLANNING','DONE'),message=S)),
        obj(dict(type=en('result'),draft=ref('Draft'))),
        obj(dict(type=en('error'),error=ref('Error')))]}}
endpoint('/ai/preferences/parse','parsePreferences','PreferenceRequest','PreferenceResult')
endpoint('/schedule/plan','plan','PlanRequest','PlanResult')
endpoint('/schedule/replan','replan','PlanRequest','PlanResult')
endpoint('/schedule/validate','validatePlan','ValidateRequest','ValidationResult')
def dump(path,x):path.write_text(json.dumps(x,ensure_ascii=False,indent=2)+'\n')
dump(p/'openapi.json',api)
for n in ['Item','Draft','Snapshot','PlanRequest','PlanResult','Preferences','Error']:
 defs=json.loads(json.dumps(D).replace('#/components/schemas/','#/$defs/'))
 dump(p/'schemas'/(n+'.schema.json'),{'$schema':'https://json-schema.org/draft/2020-12/schema','$ref':'#/$defs/'+n,'$defs':defs})
