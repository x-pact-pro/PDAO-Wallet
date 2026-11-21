
const { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3')
const { deflateRawSync } = require('node:zlib')
const s3 = new S3Client({})
const B = process.env.BUCKET
const PREFIX = 'securityagent/source-files/'
const ZIPKEY = 'securityagent/source-archives/pdao-wallet-critical-20261117.zip'
function crc32(bytes) {
 let c = 0xffffffff
 for (const b of bytes) { c ^= b; for (let k=0;k<8;k++) c = (c>>>1) ^ ((c&1)?0xedb88320:0) }
 return (c^0xffffffff)>>>0
}
function createZip(files) {
 const body = [], directory = []
 let offset = 0
 for (const [filename, raw] of files) {
   const name = Buffer.from(filename, 'utf8')
   const compressed = deflateRawSync(raw, { level: 6 })
   const crc = crc32(raw)
   const header = Buffer.alloc(30)
   header.writeUInt32LE(0x04034b50,0); header.writeUInt16LE(20,4)
   header.writeUInt16LE(8,8); header.writeUInt32LE(crc,14)
   header.writeUInt32LE(compressed.length,18); header.writeUInt32LE(raw.length,22)
   header.writeUInt16LE(name.length,26)
   body.push(header,name,compressed)
   const cd = Buffer.alloc(46)
   cd.writeUInt32LE(0x02014b50,0); cd.writeUInt16LE(20,4); cd.writeUInt16LE(20,6)
   cd.writeUInt16LE(8,10); cd.writeUInt32LE(crc,16)
   cd.writeUInt32LE(compressed.length,20); cd.writeUInt32LE(raw.length,24)
   cd.writeUInt16LE(name.length,28); cd.writeUInt32LE(offset,42)
   directory.push(cd,name)
   offset += header.length + name.length + compressed.length
 }
 const d=Buffer.concat(directory)
 const end = Buffer.alloc(22)
 end.writeUInt32LE(0x06054b50,0)
 end.writeUInt16LE(files.length,8); end.writeUInt16LE(files.length,10)
 end.writeUInt32LE(d.length,12); end.writeUInt32LE(offset,16)
 return Buffer.concat([...body,d,end])
}
exports.handler = async () => {
 let continuation
 const objects=[]
 do {
   const v=await s3.send(new ListObjectsV2Command({Bucket:B,Prefix:PREFIX,ContinuationToken:continuation,MaxKeys:1000}))
   for (const o of v.Contents || []) {
     if (!o.Key || o.Key.endsWith('/')) continue
     objects.push(o.Key)
   }
   continuation=v.NextContinuationToken
 } while (continuation)
 if (objects.length < 10 || objects.length > 100) throw new Error('Unexpected source asset count')
 objects.sort()
 const files=[]
 for (const key of objects) {
   const v=await s3.send(new GetObjectCommand({Bucket:B,Key:key}))
   const raw=Buffer.from(await v.Body.transformToByteArray())
   files.push([key.slice(PREFIX.length),raw])
 }
 const zipped=createZip(files)
 const done=await s3.send(new PutObjectCommand({Bucket:B,Key:ZIPKEY,Body:zipped,ContentType:'application/zip',ServerSideEncryption:'AES256'}))
 return { key:ZIPKEY, files:files.length, bytes:zipped.length, etag:done.ETag }
}
