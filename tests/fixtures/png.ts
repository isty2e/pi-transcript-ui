import {crc32, deflateSync} from "node:zlib";

function uint32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function chunk(name: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(name), data]);
  return Buffer.concat([uint32(data.length), body, uint32(crc32(body))]);
}

// Store rather than compress the scanlines so dimensions control the payload size.
export function png(width = 1, height = 1) {
  const header = Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 6, 0, 0, 0])]);
  const stride = 1 + width * 4;
  const pixels = Buffer.alloc(stride * height, 255);
  for (let row = 0; row < pixels.length; row += stride) pixels[row] = 0;

  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, {level: 0})), chunk("IEND", Buffer.alloc(0)),
  ]);
  return {type: "image" as const, mimeType: "image/png", data: bytes.toString("base64")};
}
