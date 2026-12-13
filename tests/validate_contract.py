from pathlib import Path
import sqlite3,json,copy
from jsonschema import Draft202012Validator,FormatChecker
from reference_algorithms import free_windows,topo,validate_example_plan
P=Path(__file__).resolve().parents[1]
def load(p):return json.loads(p.read_text())
def reject(fn):
    try:fn()
    except (ValueError,sqlite3.IntegrityError):return
    raise AssertionError('expected rejection')
c=sqlite3.connect(':memory:');c.executescript((P/'frontend/database/001_init.sql').read_text())
assert c.execute('pragma foreign_keys').fetchone()[0]==1
assert c.execute('pragma user_version').fetchone()[0]==1
assert c.execute('pragma integrity_check').fetchone()[0]=='ok'
assert c.execute("select count(*) from sqlite_master where type='table' and name not like 'sqlite_%'").fetchone()[0]==19
c.execute("insert into items(id,kind,title,created_at,updated_at) values('a','FLEXIBLE','A',0,0)")
c.execute("insert into items(id,kind,title,created_at,updated_at) values('b','PROJECT','B',0,0)")
c.execute("insert into task_steps(id,item_id,title,estimated_minutes,remaining_minutes,created_at,updated_at) values('s','b','Step',30,30,0,0)")
c.execute("insert into completion_events(id,operation_id,item_id,completed_at) values('c1','op1','a',1)")
reject(lambda:c.execute("insert into completion_events(id,operation_id,item_id,completed_at) values('c2','op2','a',2)"))
c.execute("update completion_events set revoked_at=3 where id='c1'");c.execute("insert into completion_events(id,operation_id,item_id,completed_at) values('c2','op2','a',4)")
reject(lambda:c.execute("insert into schedule_blocks(id,item_id,step_id,start_at,end_at,mobility,source,created_at,updated_at) values('x','a','s',1,2,'MOVABLE','AI',0,0)"))
reject(lambda:c.execute("insert into schedule_blocks(id,item_id,start_at,end_at,mobility,source,created_at,updated_at) values('x','a',2,1,'MOVABLE','AI',0,0)"))
assert not c.execute('pragma foreign_key_check').fetchall()
print('PASS SQLite: 19 tables, integrity, foreign keys, time check, duplicate completion, revoke/recomplete')
api=load(P/'contracts/openapi.json');defs=api['components']['schemas']
for s in defs.values():Draft202012Validator.check_schema(s)
def refs(x):
    if isinstance(x,dict):
        if '$ref' in x:assert x['$ref'].startswith('#/components/schemas/') and x['$ref'].split('/')[-1] in defs,x
        for v in x.values():refs(v)
    if isinstance(x,list):
        for v in x:refs(v)
refs(api)
for s in (P/'contracts/schemas').glob('*.json'):Draft202012Validator.check_schema(load(s))
for fname,stype in [('plan-request','PlanRequest'),('plan-result','PlanResult'),('draft-example','Draft')]:
    Draft202012Validator(load(P/f'contracts/schemas/{stype}.schema.json'),format_checker=FormatChecker()).validate(load(P/f'contracts/fixtures/{fname}.json'))
print(f'PASS {len(api["paths"])} API paths, {len(defs)} component schemas, local references, 3 typed examples')
cases=load(P/'contracts/fixtures/algorithm-cases.json')
for x in cases['intervalCases']:assert free_windows(x['available'],x['busy'])==x['expectedFree'],x['id']
for x in cases['dependencyCases']:
    if 'error' in x:reject(lambda:topo(x['nodes'],x['edges']))
    else:assert topo(x['nodes'],x['edges'])==x['expectedOrder']
print('PASS 3 interval fixtures, 2 DAG fixtures')
req=load(P/'contracts/fixtures/plan-request.json');res=load(P/'contracts/fixtures/plan-result.json');assert validate_example_plan(req['snapshot'],res)
for mode in ('stale','protected','overlap'):
    r=copy.deepcopy(res)
    if mode=='stale':r['baseRevision']=6
    if mode=='protected':r['operations'][0]['blockId']='meeting-b'
    if mode=='overlap':r['operations'][0].update(startAt='2026-11-30T10:00:00+08:00',endAt='2026-11-30T11:00:00+08:00')
    reject(lambda:validate_example_plan(req['snapshot'],r))
print('PASS example plan plus 3 negative cases: stale, protected, overlap')
print('LIMIT: contract/reference subset only; no full OpenAPI validator, CP-SAT solver, ArkData/ArkTS or emulator execution.')
