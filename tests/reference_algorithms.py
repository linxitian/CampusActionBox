"""Reference oracle for contract examples, not the production scheduler."""
from datetime import datetime

def merge(intervals):
    out=[]
    for a,b in sorted(intervals):
        if a>=b: raise ValueError('invalid interval')
        if out and a<=out[-1][1]: out[-1][1]=max(b,out[-1][1])
        else: out.append([a,b])
    return out

def free_windows(available,busy):
    result=[]; occupied=merge(busy)
    for a,b in merge(available):
        cursor=a
        for c,d in occupied:
            if d<=cursor: continue
            if c>=b: break
            if c>cursor: result.append([cursor,min(c,b)])
            cursor=max(cursor,d)
            if cursor>=b: break
        if cursor<b: result.append([cursor,b])
    return result

def topo(nodes,edges):
    incoming={n:0 for n in nodes}; outgoing={n:[] for n in nodes}
    for a,b in edges:
        if a not in incoming or b not in incoming or a==b: raise ValueError('invalid dependency')
        incoming[b]+=1;outgoing[a].append(b)
    ready=sorted(n for n in nodes if not incoming[n]); result=[]
    while ready:
        a=ready.pop(0);result.append(a)
        for b in outgoing[a]:
            incoming[b]-=1
            if incoming[b]==0: ready.append(b);ready.sort()
    if len(result)!=len(nodes): raise ValueError('cycle')
    return result

def overlaps(a,b):return a[0]<b[1] and b[0]<a[1]
def ts(x):return datetime.fromisoformat(x).timestamp()/60

def validate_example_plan(snapshot,result):
    """Subset only: revision, protected blocks, range, overlaps, work limits."""
    if snapshot['revision']!=result['baseRevision']:raise ValueError('stale')
    blocks={b['id']:dict(b) for b in snapshot['blocks']};items={i['id']:i for i in snapshot['items']};seen=set()
    for op in result['operations']:
        if op['op']=='CREATE_BLOCK':
            b=op['block'];bid=b['id']
            if bid in blocks or b['mobility']!='MOVABLE' or b['source']!='AI' or b['status']!='ACTIVE':raise ValueError('bad create')
            blocks[bid]=b=dict(b)
        else:
            bid=op['blockId'];b=blocks[bid]
            if b['mobility']!='MOVABLE' or b['revision']!=op['expectedRevision'] or b['status']!='ACTIVE':raise ValueError('protected or stale block')
            if ts(b['startAt'])<ts(snapshot['now']):raise ValueError('past block')
            if op['op']=='REMOVE_BLOCK':b['status']='INVALIDATED'
            elif op['op']=='MOVE_BLOCK':b.update(startAt=op['startAt'],endAt=op['endAt'])
            else:raise ValueError('invalid operation')
        if bid in seen:raise ValueError('duplicate operation')
        seen.add(bid);i=items[b['itemId']]
        if i['kind'] not in ('FLEXIBLE','PROJECT') or i['status'] not in ('PENDING','IN_PROGRESS'):raise ValueError('bad item')
        if b['status']=='ACTIVE':
            a,z=ts(b['startAt']),ts(b['endAt'])
            if not ts(snapshot['now'])<=a<z<=ts(snapshot['horizonEnd']):raise ValueError('range')
            if i['deadlineAt'] and z>ts(i['deadlineAt']):raise ValueError('deadline')
    active=[b for b in blocks.values() if b['status']=='ACTIVE']
    for j,b in enumerate(active):
        for c in active[j+1:]:
            if 'MOVABLE' in (b['mobility'],c['mobility']) and overlaps([ts(b['startAt']),ts(b['endAt'])],[ts(c['startAt']),ts(c['endAt'])]):raise ValueError('overlap')
    for i in items.values():
        if i['kind']=='FLEXIBLE' and i['remainingMinutes'] is not None:
            total=sum(ts(b['endAt'])-max(ts(b['startAt']),ts(snapshot['now'])) for b in active if b['itemId']==i['id'] and ts(b['endAt'])>ts(snapshot['now']))
            if total>i['remainingMinutes']:raise ValueError('overallocated')
    return True
