import {test} from 'node:test'
import assert from 'node:assert/strict'
import {retryDelay} from '../../frontend/entry/src/main/ets/data/Retry.ts'

test('transient HTTP rejections have two bounded retries, including non-JSON proxy errors',()=>{
  for(const code of [429,502,503,504]){
    assert.deepEqual([0,1,2,3].map(i=>retryDelay(code,i,'<html>busy</html>')),[400,800,0,0])
    assert.equal(retryDelay(code,0,'{"retryable":true}'),400)
    assert.equal(retryDelay(code,0,'{"retryable":false}'),0)
    assert.equal(retryDelay(code,0,'{}',true),0)
  }
  for (const value of ['AI_UNAVAILABLE','UNCONFIGURED'])assert.equal(retryDelay(503,0,JSON.stringify({code:value})),0)
  for(const code of [0,200,400,401,403,404,409,413,422,500])assert.equal(retryDelay(code,0,'{}'),0)
})
