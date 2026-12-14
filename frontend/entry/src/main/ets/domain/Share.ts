// Require a grant-backed file URI. MIME sniffing and the size limit are enforced by Client.saveImage.
export function validImageUri(uri:string):boolean {
  return /^file:\/\/[\w.-]+\/.+/.test(uri) && !/\.\.|%2e|%2f|%5c|\\|\u0000/i.test(uri)
}
