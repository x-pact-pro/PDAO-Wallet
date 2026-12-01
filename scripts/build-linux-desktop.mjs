import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, cpSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
const root = resolve(import.meta.dirname,'..')
const index = readFileSync(resolve(root,'dist/index.html'),'utf8')
if (!index.includes('pdao-config.js')) throw Error('Missing wallet configuration')
const output = resolve(root,'dist-linux')
rmSync(output,{force:true,recursive:true})
mkdirSync(output,{recursive:true})
cpSync(resolve(root,'dist'),output,{recursive:true})
const html = readFileSync(resolve(output,'index.html'),'utf8')
writeFileSync(resolve(output,'index.html'),html.replaceAll('src="/','src="./').replaceAll('href="/','href="./'))
