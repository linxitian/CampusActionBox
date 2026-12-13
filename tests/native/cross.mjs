import {readFileSync} from 'node:fs'
import {offline,validatePlan} from '../../frontend/entry/src/main/ets/domain/Planner.ts'
const cases=JSON.parse(readFileSync(0,'utf8'))
const results=cases.map(({request,result})=>{
  validatePlan(request,result)
  const local=offline(request)
  validatePlan(request,local)
  return local
})
process.stdout.write(JSON.stringify(results))
