import { deflateSync, crc32 } from 'node:zlib'
import { encode } from 'uqr'

const field = (id: string, value: string) => id + String(value.length).padStart(2, '0') + value

/** CRC-16/CCITT-FALSE, required at the end of every Pix code. */
export function crc16(text: string): string {
  let crc = 0xffff
  for (const byte of Buffer.from(text)) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1
    crc &= 0xffff
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}

/** A well-formed Pix code whose key does not exist, so no bank can pay it. */
export function pixCode(amount: number, id: string): string {
  const txid = id.replace(/[^a-zA-Z0-9]/g, '').slice(-25)
  const code =
    field('00', '01') +
    field('26', field('00', 'br.gov.bcb.pix') + field('01', 'teste@maquininha.invalid')) +
    field('52', '0000') +
    field('53', '986') +
    field('54', amount.toFixed(2)) +
    field('58', 'BR') +
    field('59', 'MAQUININHA TESTE') +
    field('60', 'SAO PAULO') +
    field('62', field('05', txid)) +
    '6304'
  return code + crc16(code)
}

/** Draws the code as a black and white PNG, in base64. */
export function qrPng(text: string, scale = 6): string {
  const { data, size } = encode(text, { border: 4 })
  const side = size * scale
  const rows = Buffer.alloc((side + 1) * side)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const dark = data[Math.floor(y / scale)]?.[Math.floor(x / scale)]
      rows[y * (side + 1) + 1 + x] = dark ? 0 : 255
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(side, 0)
  header.writeUInt32BE(side, 4)
  header.set([8, 0, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}
