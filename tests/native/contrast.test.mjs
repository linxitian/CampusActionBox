import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

function pixels(hex,under=[255,255,255]){
  const rgb=hex.slice(-6)
  const opacity=hex.length===9?parseInt(hex.slice(1,3),16)/255:1
  return [0,2,4].map((start,j)=>parseInt(rgb.slice(start,start+2),16)*opacity+under[j]*(1-opacity))
}
function light(rgb){
  return rgb.map(n=>n/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
    .reduce((sum,v,j)=>sum+v*[.2126,.7152,.0722][j],0)
}
for(const mode of ['base','dark'])test(mode+' text and controls preserve contrast on their actual theme surfaces',()=>{
  const resource=new URL('../../frontend/entry/src/main/resources/'+mode+'/element/color.json',import.meta.url)
  const colors=Object.fromEntries(JSON.parse(readFileSync(resource,'utf8')).color.map(row=>[row.name,row.value]))
  colors.white='#FFFFFF'
  const pairs=[['ink','overlay'],['ink','surface'],['ink','tint'],['text','soft'],['text','tint'],['muted','background'],['muted','surface'],
    ['muted','tint'],['danger_text','surface'],['danger_text','rose'],['white','action_fill'],['toast_action','toast_bg']]
  for(const [text,surface] of pairs){
    const base=pixels(colors[surface],pixels(colors.background))
    const a=light(base),b=light(pixels(colors[text],base))
    const ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05)
    assert.ok(ratio>=4.5,text+' on '+surface+' has contrast '+ratio)
  }
})
