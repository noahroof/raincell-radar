// Decoder for NWS Level III digital radial products (N0B reflectivity / N0G velocity, packet 16)
import Bunzip from 'seek-bzip';

const i16 = (b, o) => { const v = (b[o] << 8) | b[o + 1]; return v & 0x8000 ? v - 0x10000 : v; };
const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const i32 = (b, o) => (i16(b, o) * 65536) + u16(b, o + 2);

export function parseLevel3(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  // WMO text header ends after the second "\r\r\n"
  let hdr = 0, seen = 0;
  for (let i = 0; i < 64 && seen < 2; i++) if (b[i] === 13 && b[i + 1] === 13 && b[i + 2] === 10) { seen++; hdr = i + 3; i += 2; }
  if (seen < 2) throw new Error('bad header');
  const m = hdr;            // message header (18 bytes)
  const p = m + 18;         // product description block (102 bytes)
  const code = i16(b, p + 12);
  const lat = i32(b, p + 2) / 1000, lon = i32(b, p + 6) / 1000;
  const volDate = u16(b, p + 22), volTime = u16(b, p + 24) * 65536 + u16(b, p + 26);
  const time = ((volDate - 1) * 86400 + volTime) * 1000;
  const elev = i16(b, p + 40) / 10;
  const min = i16(b, p + 42) / 10, inc = i16(b, p + 44) / 10, levels = i16(b, p + 46);
  const comp = i16(b, p + 82);
  const symOff = i32(b, p + 90) * 2; // halfwords from message header start
  let sym;
  if (comp > 0) sym = new Uint8Array(Bunzip.decode(Buffer.from(b.subarray(p + 102))));
  else sym = b.subarray(m + symOff);
  // symbology block: -1, id, len(4), nlayers, -1, layerlen(4), packet...
  let o = 16;
  const pkt = u16(sym, o);
  if (pkt !== 16) throw new Error('unsupported packet ' + pkt.toString(16));
  const nBins = i16(sym, o + 4), nRad = i16(sym, o + 12);
  o += 14;
  const az = new Float32Array(nRad), daz = new Float32Array(nRad);
  const bins = new Uint8Array(nRad * nBins);
  for (let r = 0; r < nRad; r++) {
    const nb = u16(sym, o); az[r] = i16(sym, o + 2) / 10; daz[r] = i16(sym, o + 4) / 10; o += 6;
    bins.set(sym.subarray(o, o + Math.min(nb, nBins)), r * nBins);
    o += nb + (nb & 1);
  }
  const gate = nBins > 1000 ? 0.25 : 1; // super-res products: 250 m gates
  return { code, lat, lon, time, elev, min, inc, levels, nBins, nRad, az, daz, bins, gate };
}

// byte -> physical value (dBZ or m/s); 0 = no data, 1 = range folded
export const value = (f, v) => v < 2 ? null : f.min + (v - 2) * f.inc;
