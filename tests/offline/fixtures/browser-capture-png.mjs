// A real tiny decoded image, generated from test-owned pixels rather than an image from a user profile.
import {deflateSync} from 'node:zlib'
function crc(bytes){
  let n=0xffffffff
  for(const value of bytes){n^=value;for(let bit=0;bit<8;bit++)n=(n&1)?(n>>>1)^0xedb88320:n>>>1}
  return (n^0xffffffff)>>>0
}
function chunk(name,data){
  const out=Buffer.alloc(12+data.length)
  out.writeUInt32BE(data.length)
  out.write(name,4,'ascii')
  data.copy(out,8)
  out.writeUInt32BE(crc(out.subarray(4,8+data.length)),8+data.length)
  return out
}
export function fixturePng(width=2,height=2,ancillary,level=-1){
  const pixels=deflateSync(Buffer.alloc((width*3+1)*height),{level})
  const blocks=[]
  for(let i=0;i<pixels.length;i+=4096)blocks.push(chunk('IDAT',pixels.subarray(i,i+4096)))
  const head=Buffer.alloc(13);head.writeUInt32BE(width);head.writeUInt32BE(height,4);head[8]=8;head[9]=2
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',head),
    ...(ancillary?[chunk('tEXt',Buffer.from(ancillary))]:[]),
    ...blocks,chunk('IEND',Buffer.alloc(0))])
}
