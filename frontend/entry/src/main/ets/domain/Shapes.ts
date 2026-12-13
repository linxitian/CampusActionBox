import { catalogJSON } from './SchemaCatalog'

// The app only uses this closed subset of JSON Schema. All refs resolve to the bundled
// contract, never to data from a file, URL, share intent or service response.
interface Shape {
  $ref?:string
  anyOf?:Shape[]
  oneOf?:Shape[]
  type?:string
  format?:string
  const?:string|number
  enum?:unknown[]
  properties?:Record<string,Shape>
  required?:string[]
  additionalProperties?:boolean
  items?:Shape
  uniqueItems?:boolean
  minimum?:number
  maximum?:number
  exclusiveMinimum?:number
  minLength?:number
  maxLength?:number
  minItems?:number
  maxItems?:number
}

const definitions=JSON.parse(catalogJSON) as Record<string,Shape>
const owns=(object:object,key:string):boolean=>Object.prototype.hasOwnProperty.call(object,key)

function validDate(value:string):boolean {
  const t=Date.parse(value+'T00:00:00Z')
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(t) && new Date(t).toISOString().slice(0,10)===value
}

function check(value:unknown,shape:Shape):boolean {
  if (shape.$ref) return check(value,definitions[shape.$ref.split('/').pop()!])
  if (shape.anyOf) return shape.anyOf.some(s=>check(value,s))
  if (shape.oneOf) return shape.oneOf.filter(s=>check(value,s)).length===1
  if (owns(shape,'const')) return value===shape.const
  if (shape.enum && !shape.enum.includes(value)) return false
  switch (shape.type) {
    case undefined:return !!shape.enum
    case 'null': return value===null
    case 'boolean': return typeof value==='boolean'
    case 'integer':
    case 'number':
      return typeof value==='number' && Number.isFinite(value) &&
        (shape.type!=='integer' || Number.isSafeInteger(value)) &&
        (shape.maximum===undefined || value<=shape.maximum) &&
        (shape.minimum===undefined || value>=shape.minimum) &&
        (shape.exclusiveMinimum===undefined || value>shape.exclusiveMinimum)
    case 'string':
      if (typeof value!=='string' || value.includes('\u0000') || value.length<(shape.minLength ?? 0) ||
        value.length>(shape.maxLength ?? 100000)) return false
      if (shape.format==='date') return validDate(value)
      if (shape.format==='date-time') return validDate(value.slice(0,10)) &&
        /^.{10}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) &&
        Number.isFinite(Date.parse(value))
      return true
    case 'array':
      if (!Array.isArray(value) || value.length<(shape.minItems ?? 0) || value.length>(shape.maxItems ?? 100000)) return false
      if (shape.uniqueItems && new Set(value.map(v=>JSON.stringify(v))).size!==value.length) return false
      return value.every(v=>check(v,shape.items!))
    case 'object': {
      if (value===null || typeof value!=='object' || Array.isArray(value)) return false
      const object=value as Record<string,unknown>
      const props=shape.properties!
      if (shape.required?.some(k=>!owns(object,k)))return false
      return Object.keys(object).every(k=>owns(props,k) ? check(object[k],props[k]) : shape.additionalProperties===true)
    }
    default:return false
  }
}

export function matches(value:unknown,schema:string):boolean {
  return owns(definitions,schema) && check(value,definitions[schema])
}
