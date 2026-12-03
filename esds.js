function readU32(data, offset) {
    if (offset + 4 > data.length) return null;
    return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

function writeU32(data, offset, value) {
    if (offset + 4 > data.length) return;
    data[offset] = (value >>> 24) & 0xff;
    data[offset + 1] = (value >>> 16) & 0xff;
    data[offset + 2] = (value >>> 8) & 0xff;
    data[offset + 3] = value & 0xff;
}

function readU16(data, offset) {
    if (offset + 2 > data.length) return null;
    return ((data[offset] << 8) | data[offset + 1]) >>> 0;
}

function writeU16(data, offset, value) {
    if (offset + 2 > data.length) return;
    data[offset] = (value >>> 8) & 0xff;
    data[offset + 1] = value & 0xff;
}

function readU24(data, offset) {
    if (offset + 3 > data.length) return null;
    return ((data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2]) >>> 0;
}

function writeU24(data, offset, value) {
    if (offset + 3 > data.length) return;
    data[offset] = (value >>> 16) & 0xff;
    data[offset + 1] = (value >>> 8) & 0xff;
    data[offset + 2] = value & 0xff;
}

function findAndParseEsds(data) {

    for (let i = 0; i < data.length - 8; i++) {

        if (data[i + 4] === 101 && data[i + 5] === 115 && data[i + 6] === 100 && data[i + 7] === 115) {
            const size = readU32(data, i);
            if (size !== null && size >= 12 && i + size <= data.length) {

                if (data[i + 12] === 0x03) {
                    return _parseEsdsPayload(data, i, size);
                }
            }
        }
    }
    return null;
}

function _parseEsdsPayload(data, esdsOffset, esdsSize) {
    let i = esdsOffset + 12;

    if (data[i] !== 0x03) return null;
    i++;

    while ((data[i] & 0x80) !== 0) i++;
    i++;

    const esIdOffset = i;
    i += 2;

    const flags = data[i];
    i++;

    if (flags & 0x80) i += 2;
    if (flags & 0x40) {
        const urlLen = data[i];
        i += 1 + urlLen;
    }
    if (flags & 0x20) i += 2;

    if (data[i] !== 0x04) return null;
    i++;

    while ((data[i] & 0x80) !== 0) i++;
    i++;

    const streamTypeOffset = i + 1;
    const bufferSizeOffset = i + 2;
    const maxBitrateOffset = i + 5;
    const avgBitrateOffset = i + 9;

    if (avgBitrateOffset + 4 > esdsOffset + esdsSize) return null;

    return {
        esId: readU16(data, esIdOffset),
        streamTypeByte: data[streamTypeOffset],
        bufferSizeDB: readU24(data, bufferSizeOffset),
        maxBitrate: readU32(data, maxBitrateOffset),
        avgBitrate: readU32(data, avgBitrateOffset),
        esIdOffset: esIdOffset,
        streamTypeOffset: streamTypeOffset,
        bufferSizeOffset: bufferSizeOffset,
        maxBitrateOffset: maxBitrateOffset,
        avgBitrateOffset: avgBitrateOffset
    };
}

export function extractEsdsBitrates(data) {
    const parsed = findAndParseEsds(data);
    if (!parsed) return null;
    return {
        maxBitrate: parsed.maxBitrate,
        avgBitrate: parsed.avgBitrate
    };
}

export function patchEsdsBitrates(data, maxBitrate, avgBitrate) {
    const parsed = findAndParseEsds(data);
    if (parsed) {
        writeU32(data, parsed.maxBitrateOffset, maxBitrate);
        writeU32(data, parsed.avgBitrateOffset, avgBitrate);
    } else {
        console.warn('patchEsdsBitrates: Could not find a valid esds box to patch.');
    }
    return data;
}

export function extractEsdsDecoderConfig(data) {
    const parsed = findAndParseEsds(data);
    if (!parsed) return null;
    return {
        esId: parsed.esId,
        streamTypeByte: parsed.streamTypeByte,
        bufferSizeDB: parsed.bufferSizeDB,
        maxBitrate: parsed.maxBitrate,
        avgBitrate: parsed.avgBitrate
    };
}

export function patchEsdsDecoderConfig(data, config) {
    if (!config) return data;
    const parsed = findAndParseEsds(data);
    if (!parsed) {
        console.warn('patchEsdsDecoderConfig: Could not find a valid esds box to patch.');
        return data;
    }
    if (Number.isFinite(config.esId)) writeU16(data, parsed.esIdOffset, config.esId);
    if (Number.isFinite(config.streamTypeByte)) data[parsed.streamTypeOffset] = config.streamTypeByte & 0xff;
    if (Number.isFinite(config.bufferSizeDB)) writeU24(data, parsed.bufferSizeOffset, config.bufferSizeDB);
    if (Number.isFinite(config.maxBitrate)) writeU32(data, parsed.maxBitrateOffset, config.maxBitrate);
    if (Number.isFinite(config.avgBitrate)) writeU32(data, parsed.avgBitrateOffset, config.avgBitrate);
    return data;
}
