import type { Error as WireError } from '../domain/Contracts'

// Only retry a known transient HTTP rejection. Never replay a stream after a frame.
export function retryDelay(status:number,attempt:number,body:string,started:boolean=false):number {
  if(started || attempt<0 || attempt>=2 || ![429,502,503,504].includes(status))return 0
  try {
    const problem=JSON.parse(body) as WireError
    if(problem?.retryable===false || problem?.code==='UNCONFIGURED' || problem?.code==='AI_UNAVAILABLE')return 0
  } catch (_) {
    // A proxy can return an HTML error without a WireError.
  }
  return 400*Math.pow(2,attempt)
}
