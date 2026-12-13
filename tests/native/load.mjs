import { registerHooks } from 'node:module'
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('.') && !name.match(/\.[mc]?[jt]s$/)) name += '.ts'
    return next(name, context)
  }
})
