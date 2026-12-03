export const encodeString = (str) => new TextEncoder().encode(str);
export const decodeString = (bytes) => new TextDecoder().decode(bytes);

export function latin1Decode(bytes) {
    let str = '';
    for (let i = 0; i < bytes.length; i++) {
        str += String.fromCharCode(bytes[i]);
    }
    return str;
}

export function latin1Encode(str) {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
        bytes[i] = str.charCodeAt(i) & 0xFF;
    }
    return bytes;
}

export function concatBuffers(...buffers) {
    const totalLength = buffers.reduce((acc, b) => acc + b.length, 0);
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const b of buffers) {
        result.set(b, offset);
        offset += b.length;
    }
    return result;
}

export function packInt32BE(value) {
    const buffer = new Uint8Array(4);
    new DataView(buffer.buffer).setUint32(0, value, false);
    return buffer;
}

export function packInt64BE(value) {
    const buffer = new Uint8Array(8);

    new DataView(buffer.buffer).setBigUint64(0, BigInt(value), false);
    return buffer;
}

export function packString4(str) {
    const buffer = new Uint8Array(4);
    const encoded = latin1Encode(str.substring(0, 4));
    buffer.set(encoded);
    return buffer;
}

export function parseFullAtom(data) {
    if (data.length < 4) {
        throw new Error("not enough data");
    }
    const version = data[0];
    const flagsBuffer = new Uint8Array([0, data[1], data[2], data[3]]);
    const flags = new DataView(flagsBuffer.buffer).getUint32(0, false);
    return { version, flags, payload: data.slice(4) };
}

export function renderFullAtom(version, flags, payload) {
    const header = new Uint8Array(4);
    header[0] = version;
    header[1] = (flags >> 16) & 0xff;
    header[2] = (flags >> 8) & 0xff;
    header[3] = flags & 0xff;
    return concatBuffers(header, payload);
}
