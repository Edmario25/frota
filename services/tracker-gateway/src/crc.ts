/**
 * CRCs dos dois protocolos.
 *
 * GT06 (Concox): CRC-ITU = CRC-16/X-25 (polinômio 0x1021 refletido = 0x8408,
 * inicial 0xFFFF, XOR final 0xFFFF), do byte de tamanho até o serial.
 * Valor de verificação padrão: "123456789" → 0x906E.
 *
 * Teltonika: CRC-16/ARC (IBM) (polinômio 0x8005 refletido = 0xA001,
 * inicial 0x0000), do codec até o "number of data 2".
 * Valor de verificação padrão: "123456789" → 0xBB3D.
 */

export function crc16X25(buf: Uint8Array, inicio = 0, fim = buf.length): number {
  let crc = 0xffff;
  for (let i = inicio; i < fim; i++) {
    crc ^= buf[i];
    for (let b = 0; b < 8; b++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
    }
  }
  return ~crc & 0xffff;
}

export function crc16Ibm(buf: Uint8Array, inicio = 0, fim = buf.length): number {
  let crc = 0x0000;
  for (let i = inicio; i < fim; i++) {
    crc ^= buf[i];
    for (let b = 0; b < 8; b++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}
