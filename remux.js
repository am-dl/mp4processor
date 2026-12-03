function beU16(data, offset) {
    if (offset + 2 > data.length) return null;
    return (data[offset] << 8) | data[offset + 1];
}

function beU32(data, offset) {
    if (offset + 4 > data.length) return null;
    return (
        ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0
    );
}

function beI32(data, offset) {
    const v = beU32(data, offset);
    return v == null ? null : (v | 0);
}

function beU64(data, offset) {
    if (offset + 8 > data.length) return null;
    const hi = beU32(data, offset);
    const lo = beU32(data, offset + 4);
    if (hi == null || lo == null) return null;
    return hi * 0x100000000 + lo;
}

function putU16(out, value) {
    out.push((value >>> 8) & 0xff, value & 0xff);
}

function putU32(out, value) {
    out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function putI32(out, value) {
    putU32(out, value >>> 0);
}

function patchU32(data, offset, value) {
    if (offset + 4 > data.length) return;
    data[offset] = (value >>> 24) & 0xff;
    data[offset + 1] = (value >>> 16) & 0xff;
    data[offset + 2] = (value >>> 8) & 0xff;
    data[offset + 3] = value & 0xff;
}

function patchU64(data, offset, value) {
    const hi = Math.floor(value / 0x100000000);
    const lo = value >>> 0;
    patchU32(data, offset, hi);
    patchU32(data, offset + 4, lo);
}

function fourccAt(data, offset) {
    return String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
}

function findSubslice(haystack, needleStr) {
    const n0 = needleStr.charCodeAt(0);
    const n1 = needleStr.charCodeAt(1);
    const n2 = needleStr.charCodeAt(2);
    const n3 = needleStr.charCodeAt(3);
    for (let i = 0; i + 4 <= haystack.length; i++) {
        if (
            haystack[i] === n0 &&
            haystack[i + 1] === n1 &&
            haystack[i + 2] === n2 &&
            haystack[i + 3] === n3
        ) {
            return i;
        }
    }
    return -1;
}

function nextBox(data, offset, end) {
    if (offset + 8 > end) return null;
    let rawSize = beU32(data, offset);
    const typ = fourccAt(data, offset + 4);
    let headerSize = 8;
    let size;
    if (rawSize === 1) {
        if (offset + 16 > end) return null;
        size = beU64(data, offset + 8);
        headerSize = 16;
    } else if (rawSize === 0) {
        size = end - offset;
    } else {
        size = rawSize;
    }
    if (size == null || size < headerSize || offset + size > end) return null;
    return { typ, offset, size, headerSize };
}

function forEachChild(data, start, end, cb) {
    let pos = start;
    while (pos + 8 <= end) {
        const box = nextBox(data, pos, end);
        if (!box) break;
        cb(box);
        pos = box.offset + box.size;
    }
}

function extractTopLevelBox(data, target) {
    let pos = 0;
    while (pos + 8 <= data.length) {
        const box = nextBox(data, pos, data.length);
        if (!box) break;
        if (box.typ === target) {
            return data.subarray(box.offset, box.offset + box.size);
        }
        pos = box.offset + box.size;
    }
    return null;
}

function findChildBox(container, target, skipHeader = 8) {
    let found = null;
    forEachChild(container, skipHeader, container.length, (box) => {
        if (!found && box.typ === target) {
            found = container.subarray(box.offset, box.offset + box.size);
        }
    });
    return found;
}

function findBoxOffsetRecursive(data, target) {
    const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'udta', 'meta']);
    function walk(start, end) {
        let pos = start;
        while (pos + 8 <= end) {
            const box = nextBox(data, pos, end);
            if (!box) break;
            if (box.typ === target) return box.offset;
            if (containers.has(box.typ)) {
                let childStart = box.offset + box.headerSize;
                if (box.typ === 'meta') childStart += 4;
                if (childStart <= box.offset + box.size) {
                    const found = walk(childStart, box.offset + box.size);
                    if (found != null) return found;
                }
            }
            pos = box.offset + box.size;
        }
        return null;
    }
    return walk(0, data.length);
}

function findTrackByHandler(moovData, handlerType) {
    let found = null;
    forEachChild(moovData, 8, moovData.length, (box) => {
        if (found || box.typ !== 'trak') return;
        const trak = moovData.subarray(box.offset, box.offset + box.size);
        const hdlrIdx = findSubslice(trak, 'hdlr');
        if (hdlrIdx < 0) return;
        const handlerOffset = hdlrIdx + 12;
        if (handlerOffset + 4 <= trak.length && fourccAt(trak, handlerOffset) === handlerType) {
            found = trak;
        }
    });
    return found;
}

function findFirstTrak(moovData) {
    return findChildBox(moovData, 'trak', 8);
}

function concatBytes(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

function u8FromArray(arr) {
    return Uint8Array.from(arr);
}

function pushBox(outArr, typ, content) {
    const size = content.length + 8;
    if (size > 0xffffffff) throw new Error('mp4: box size overflow');
    putU32(outArr, size);
    for (let i = 0; i < 4; i++) outArr.push(typ.charCodeAt(i));
    for (let i = 0; i < content.length; i++) outArr.push(content[i]);
}

function pushFullBox(outArr, typ, version, flags, content) {
    const full = [];
    full.push(version & 0xff);
    full.push((flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff);
    for (let i = 0; i < content.length; i++) full.push(content[i]);
    pushBox(outArr, typ, full);
}

function wrapBox(typ, contentBytes) {
    const out = [];
    const content = contentBytes instanceof Uint8Array ? contentBytes : u8FromArray(contentBytes);
    pushBox(out, typ, content);
    return u8FromArray(out);
}

function sampleEntryHeaderSize(entryType) {
    if (['encv', 'avc1', 'avc3', 'hvc1', 'hev1', 'dvh1', 'dvhe'].includes(entryType)) return 86;
    if (['enca', 'mp4a', 'alac', 'ac-3', 'ec-3'].includes(entryType)) return 36;
    if (['c608', 'c708', 'text', 'tx3g', 'wvtt', 'stpp'].includes(entryType)) return 8;
    return 36;
}

function findOriginalFormat(entryData) {
    const sinfIdx = findSubslice(entryData, 'sinf');
    if (sinfIdx < 4) return null;
    const sinfSize = beU32(entryData, sinfIdx - 4);
    if (sinfSize == null || sinfSize < 16 || sinfIdx - 4 + sinfSize > entryData.length) return null;
    const sinf = entryData.subarray(sinfIdx - 4, sinfIdx - 4 + sinfSize);
    const frmaIdx = findSubslice(sinf, 'frma');
    if (frmaIdx < 4 || beU32(sinf, frmaIdx - 4) !== 12) return null;
    return fourccAt(sinf, frmaIdx + 4);
}

function removeSinfFromEntry(entryData) {
    if (entryData.length < 16) return entryData.slice();
    const entryType = fourccAt(entryData, 4);
    const headerSize = sampleEntryHeaderSize(entryType);
    if (entryData.length < headerSize) return entryData.slice();
    const out = Array.from(entryData.subarray(0, headerSize));
    forEachChild(entryData, headerSize, entryData.length, (box) => {
        if (box.typ !== 'sinf') {
            for (let i = box.offset; i < box.offset + box.size; i++) out.push(entryData[i]);
        }
    });
    patchU32(out, 0, out.length);
    return u8FromArray(out);
}

function cleanEncryptedSampleEntry(entryData) {
    if (entryData.length < 16) return entryData.slice();
    const entryType = fourccAt(entryData, 4);
    const headerSize = sampleEntryHeaderSize(entryType);
    if (entryData.length < headerSize) return entryData.slice();
    let originalFormat = findOriginalFormat(entryData);
    if (!originalFormat) {
        if (entryType === 'enca') originalFormat = 'mp4a';
        else if (entryType === 'encv') originalFormat = 'avc1';
        else originalFormat = entryType;
    }
    const out = [];
    for (let i = 0; i < 4; i++) out.push(entryData[i]);
    for (let i = 0; i < 4; i++) out.push(originalFormat.charCodeAt(i));
    for (let i = 8; i < headerSize; i++) out.push(entryData[i]);
    forEachChild(entryData, headerSize, entryData.length, (box) => {
        if (box.typ !== 'sinf') {
            for (let i = box.offset; i < box.offset + box.size; i++) out.push(entryData[i]);
        }
    });
    patchU32(out, 0, out.length);
    return u8FromArray(out);
}

function cleanStsdContent(stsdContent, preferredDescIndex) {
    if (stsdContent.length < 8) return stsdContent.slice();
    const versionFlags = stsdContent.subarray(0, 4);
    const entryCount = beU32(stsdContent, 4) || 0;
    const entries = [];
    let offset = 8;
    for (let i = 0; i < entryCount; i++) {
        const entrySize = beU32(stsdContent, offset);
        if (entrySize == null || entrySize < 8 || offset + entrySize > stsdContent.length) break;
        const entry = stsdContent.subarray(offset, offset + entrySize);
        const entryType = fourccAt(entry, 4);
        const cleaned =
            entryType === 'enca' || entryType === 'encv' || entryType === 'encs' || entryType === 'encm'
                ? cleanEncryptedSampleEntry(entry)
                : removeSinfFromEntry(entry);
        entries.push(cleaned);
        offset += entrySize;
    }
    let chosen = entries;
    if (preferredDescIndex != null && entries.length > 0) {
        chosen = [entries[preferredDescIndex] || entries[0]];
    }
    const out = [];
    for (let i = 0; i < 4; i++) out.push(versionFlags[i]);
    putU32(out, chosen.length);
    for (const entry of chosen) {
        for (let i = 0; i < entry.length; i++) out.push(entry[i]);
    }
    return u8FromArray(out);
}

function extractStsdContent(origData, preferredDescIndex, handlerType) {
    const moov = extractTopLevelBox(origData, 'moov') || (fourccAt(origData, 4) === 'moov' ? origData : null);
    if (!moov) return null;
    const trak = findTrackByHandler(moov, handlerType);
    if (!trak) return null;
    const mdia = findChildBox(trak, 'mdia', 8);
    if (!mdia) return null;
    const minf = findChildBox(mdia, 'minf', 8);
    if (!minf) return null;
    const stbl = findChildBox(minf, 'stbl', 8);
    if (!stbl) return null;
    const stsd = findChildBox(stbl, 'stsd', 8);
    if (!stsd || stsd.length < 16) return null;
    return cleanStsdContent(stsd.subarray(8), preferredDescIndex);
}

function preferredSampleDescriptionIndex(samples) {
    const counts = new Map();
    for (const sample of samples) {
        if (sample.size <= 0) continue;
        counts.set(sample.descIndex, (counts.get(sample.descIndex) || 0) + 1);
    }
    let bestIdx = 0;
    let bestCount = -1;
    for (const [idx, count] of counts) {
        if (count > bestCount) {
            bestCount = count;
            bestIdx = idx;
        }
    }
    return bestIdx;
}

function extractSampleRateFromStsd(stsdContent) {
    if (!stsdContent || stsdContent.length < 44) return null;
    const sampleRate = beU32(stsdContent, 40) >>> 16;
    if (sampleRate >= 8000 && sampleRate <= 384000) return sampleRate;
    return null;
}

function extractTrackTimescale(origData, handlerType, fallback) {
    const moov = extractTopLevelBox(origData, 'moov') || (fourccAt(origData, 4) === 'moov' ? origData : null);
    if (!moov) return fallback;
    const trak = findTrackByHandler(moov, handlerType);
    if (!trak) return fallback;
    const mdia = findChildBox(trak, 'mdia', 8);
    if (!mdia) return fallback;
    const mdhd = findChildBox(mdia, 'mdhd', 8);
    if (!mdhd || mdhd.length < 28) return fallback;
    const version = mdhd[8];
    if (version === 0 && mdhd.length >= 24) return beU32(mdhd, 20) ?? fallback;
    if (version === 1 && mdhd.length >= 32) return beU32(mdhd, 28) ?? fallback;
    return fallback;
}

function patchMvhdDuration(data, duration, timescale) {
    const out = data.slice();
    if (out.length < 32) return out;
    if (out[8] === 0) {
        patchU32(out, 20, timescale);
        patchU32(out, 24, Math.min(duration, 0xffffffff));
    } else {
        patchU32(out, 28, timescale);
        patchU64(out, 32, duration);
    }
    return out;
}

function patchTkhdDuration(data, duration) {
    const out = data.slice();
    if (out.length < 32) return out;

    out[9] = (7 >>> 16) & 0xff;
    out[10] = (7 >>> 8) & 0xff;
    out[11] = 7 & 0xff;
    if (out[8] === 0) {
        patchU32(out, 28, Math.min(duration, 0xffffffff));
    } else {
        patchU64(out, 36, duration);
    }
    return out;
}

function patchMdhdDuration(data, duration, timescale) {
    const out = data.slice();
    if (out.length < 32) return out;
    if (out[8] === 0) {
        patchU32(out, 20, timescale);
        patchU32(out, 24, Math.min(duration, 0xffffffff));
    } else {
        patchU32(out, 28, timescale);
        patchU64(out, 32, duration);
    }
    return out;
}

function patchFirstChunkOffset(trak, chunkOffset) {
    const out = trak.slice();
    const stcoOffset = findBoxOffsetRecursive(out, 'stco');
    if (stcoOffset != null) {
        const entryCountOffset = stcoOffset + 12;
        const firstEntryOffset = stcoOffset + 16;
        if (firstEntryOffset + 4 <= out.length && (beU32(out, entryCountOffset) || 0) > 0) {
            if (chunkOffset > 0xffffffff) throw new Error('mux: chunk offset too large for stco');
            patchU32(out, firstEntryOffset, chunkOffset);
            return out;
        }
    }
    const co64Offset = findBoxOffsetRecursive(out, 'co64');
    if (co64Offset != null) {
        const entryCountOffset = co64Offset + 12;
        const firstEntryOffset = co64Offset + 16;
        if (firstEntryOffset + 8 <= out.length && (beU32(out, entryCountOffset) || 0) > 0) {
            patchU64(out, firstEntryOffset, chunkOffset);
            return out;
        }
    }
    throw new Error('mux: unable to patch chunk offset');
}

function replaceFirstChildBox(parent, typ, replacement) {
    let pos = 8;
    while (pos + 8 <= parent.length) {
        const box = nextBox(parent, pos, parent.length);
        if (!box) break;
        if (box.typ === typ) {
            const before = parent.subarray(0, box.offset);
            const after = parent.subarray(box.offset + box.size);
            const out = new Uint8Array(before.length + replacement.length + after.length);
            out.set(before, 0);
            out.set(replacement, before.length);
            out.set(after, before.length + replacement.length);
            patchU32(out, 0, out.length);
            return out;
        }
        pos = box.offset + box.size;
    }
    return parent.slice();
}

function patchMoovFirstTrakChunkOffset(moov, offset) {
    const trak = findFirstTrak(moov);
    if (!trak) return moov.slice();
    const patchedTrak = patchFirstChunkOffset(trak, offset);
    return replaceFirstChildBox(moov, 'trak', patchedTrak);
}

function extractTrackId(moov, handlerType, fallback = 0) {
    const trak = findTrackByHandler(moov, handlerType);
    if (!trak) return fallback;
    const tkhd = findChildBox(trak, 'tkhd', 8);
    if (!tkhd || tkhd.length < 32) return fallback;
    if (tkhd[8] === 0) return beU32(tkhd, 20) ?? fallback;
    return beU32(tkhd, 28) ?? fallback;
}

function extractTrexDefaults(moov, targetTrackId) {
    const isAlac = findSubslice(moov, 'alac') >= 0 || findSubslice(moov, 'ALAC') >= 0;
    let defaults = { duration: isAlac ? 4096 : 1024, size: 0, flags: 0 };
    const mvex = findChildBox(moov, 'mvex', 8);
    if (!mvex) return defaults;
    forEachChild(mvex, 8, mvex.length, (box) => {
        if (box.typ !== 'trex' || box.size < 32) return;
        const trex = mvex.subarray(box.offset, box.offset + box.size);
        const trackId = beU32(trex, 12) || 0;
        if (targetTrackId === 0 || trackId === targetTrackId) {
            defaults = {
                duration: beU32(trex, 20) ?? defaults.duration,
                size: beU32(trex, 24) ?? 0,
                flags: beU32(trex, 28) ?? 0
            };
        }
    });
    return defaults;
}

function parseTfhd(data, info) {
    if (data.length < 8) return;
    const flags = ((data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
    info.trackId = beU32(data, 4) || 0;
    let offset = 8;
    if (flags & 0x01 && offset + 8 <= data.length) {
        info.baseDataOffset = beU64(data, offset);
        offset += 8;
    }
    if (flags & 0x02 && offset + 4 <= data.length) {
        info.descIndex = beU32(data, offset) || 0;
        offset += 4;
    }
    if (flags & 0x08 && offset + 4 <= data.length) {
        info.defaultDuration = beU32(data, offset) ?? info.defaultDuration;
        offset += 4;
    }
    if (flags & 0x10 && offset + 4 <= data.length) {
        info.defaultSize = beU32(data, offset) || 0;
        offset += 4;
    }
    if (flags & 0x20 && offset + 4 <= data.length) {
        info.defaultSampleFlags = beU32(data, offset) || 0;
    }
}

function parseTrun(data) {
    const entries = [];
    if (data.length < 8) return { entries, dataOffset: null };
    const version = data[0];
    const flags = ((data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
    const sampleCount = beU32(data, 4) || 0;
    let offset = 8;
    let dataOffset = null;
    if (flags & 0x01 && offset + 4 <= data.length) {
        dataOffset = beI32(data, offset);
        offset += 4;
    }
    let firstSampleFlags = null;
    if (flags & 0x04 && offset + 4 <= data.length) {
        firstSampleFlags = beU32(data, offset);
        offset += 4;
    }
    for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex++) {
        const entry = {
            duration: null,
            size: null,
            sampleFlags: null,
            compositionTimeOffset: 0
        };
        if (flags & 0x100 && offset + 4 <= data.length) {
            entry.duration = beU32(data, offset);
            offset += 4;
        }
        if (flags & 0x200 && offset + 4 <= data.length) {
            entry.size = beU32(data, offset);
            offset += 4;
        }
        if (flags & 0x400 && offset + 4 <= data.length) {
            entry.sampleFlags = beU32(data, offset);
            offset += 4;
        } else if (sampleIndex === 0) {
            entry.sampleFlags = firstSampleFlags;
        }
        if (flags & 0x800 && offset + 4 <= data.length) {
            entry.compositionTimeOffset =
                version === 1 ? beI32(data, offset) || 0 : beU32(data, offset) || 0;
            offset += 4;
        }
        entries.push(entry);
    }
    return { entries, dataOffset };
}

function parseMoofMdat(
    moofData,
    mdatPayload,
    defaultDuration,
    defaultSize,
    defaultFlags,
    trackId,
    moofOffset,
    mdatDataOffset
) {
    const samples = [];
    forEachChild(moofData, 8, moofData.length, (trafBox) => {
        if (trafBox.typ !== 'traf') return;
        const info = {
            trackId: 0,
            descIndex: 0,
            defaultDuration,
            defaultSize,
            defaultSampleFlags: defaultFlags,
            baseDataOffset: null
        };
        const truns = [];
        forEachChild(moofData, trafBox.offset + 8, trafBox.offset + trafBox.size, (inner) => {
            const payload = moofData.subarray(inner.offset + 8, inner.offset + inner.size);
            if (inner.typ === 'tfhd') parseTfhd(payload, info);
            else if (inner.typ === 'trun') truns.push(parseTrun(payload));
        });
        if (info.trackId !== trackId) return;

        const base = info.baseDataOffset != null ? info.baseDataOffset : moofOffset;
        const descIndex = Math.max(0, (info.descIndex || 0) - 1);
        let mdatPos = null;
        for (const { entries, dataOffset } of truns) {
            if (dataOffset != null) {
                mdatPos = base + dataOffset - mdatDataOffset;
            } else if (mdatPos == null) {
                mdatPos = 0;
            }
            let readOffset = Math.max(0, mdatPos | 0);
            for (const entry of entries) {
                const sampleSize = entry.size != null ? entry.size : info.defaultSize;
                const duration = entry.duration != null ? entry.duration : info.defaultDuration;
                const flags = entry.sampleFlags != null ? entry.sampleFlags : info.defaultSampleFlags;
                if (sampleSize > 0 && readOffset + sampleSize <= mdatPayload.length) {
                    samples.push({
                        data: mdatPayload.subarray(readOffset, readOffset + sampleSize),
                        duration,
                        descIndex,
                        compositionTimeOffset: entry.compositionTimeOffset || 0,
                        isSync: (flags & 0x10000) === 0,
                        size: sampleSize
                    });
                    readOffset += sampleSize;
                }
            }
            mdatPos = readOffset;
        }
    });
    return samples;
}

function scanTopLevelBoxes(data) {
    const boxes = [];
    let offset = 0;
    while (offset + 8 <= data.length) {
        const box = nextBox(data, offset, data.length);
        if (!box) break;
        boxes.push(box);
        offset = box.offset + box.size;
    }
    return boxes;
}

function extractAudioSamples(data) {
    const boxes = scanTopLevelBoxes(data);
    let moovData = null;
    let ftypData = null;
    for (const box of boxes) {
        if (box.typ === 'ftyp') ftypData = data.subarray(box.offset, box.offset + box.size);
        if (box.typ === 'moov') moovData = data.subarray(box.offset, box.offset + box.size);
    }
    if (!moovData) {
        throw new Error('fmp4-to-m4a: missing moov');
    }
    const trackId = extractTrackId(moovData, 'soun', 0);
    if (!trackId) {
        throw new Error('fmp4-to-m4a: missing audio track id');
    }
    const trex = extractTrexDefaults(moovData, trackId);
    const samples = [];
    let pendingMoof = null;
    for (const box of boxes) {
        if (box.typ === 'moof') {
            pendingMoof = box;
        } else if (box.typ === 'mdat' && pendingMoof) {
            const moof = pendingMoof;
            pendingMoof = null;
            const moofData = data.subarray(moof.offset, moof.offset + moof.size);
            const mdatPayload = data.subarray(box.offset + box.headerSize, box.offset + box.size);
            samples.push(
                ...parseMoofMdat(
                    moofData,
                    mdatPayload,
                    trex.duration,
                    trex.size,
                    trex.flags,
                    trackId,
                    moof.offset,
                    box.offset + box.headerSize
                )
            );
        }
    }
    if (findSubslice(moovData, 'alac') >= 0 || findSubslice(moovData, 'ALAC') >= 0) {
        for (const sample of samples) {
            if (sample.duration === 0 || sample.duration === 1024) sample.duration = 4096;
        }
    }
    return { samples, moovData, ftypData };
}

function buildUdta() {
    const meta = [];
    putU32(meta, 0);
    const hdlr = [];
    putU32(hdlr, 0);
    hdlr.push(...[0x6d, 0x64, 0x69, 0x72]);
    putU32(hdlr, 0x6170706c);
    putU32(hdlr, 0);
    putU32(hdlr, 0);
    hdlr.push(0);
    pushFullBox(meta, 'hdlr', 0, 0, hdlr);
    pushBox(meta, 'ilst', []);
    return wrapBox('udta', wrapBox('meta', u8FromArray(meta)));
}

function buildMvhd(totalDuration, timescale) {
    const content = [];
    putU32(content, 0);
    putU32(content, 0);
    putU32(content, timescale);
    putU32(content, Math.min(totalDuration, 0xffffffff));
    putU32(content, 0x00010000);
    putU16(content, 0x0100);
    for (let i = 0; i < 10; i++) content.push(0);
    for (const value of [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]) putU32(content, value);
    for (let i = 0; i < 24; i++) content.push(0);
    putU32(content, 2);
    const out = [];
    pushFullBox(out, 'mvhd', 0, 0, content);
    return u8FromArray(out);
}

function buildTkhd(totalDuration) {
    const content = [];
    putU32(content, 0);
    putU32(content, 0);
    putU32(content, 1);
    putU32(content, 0);
    putU32(content, Math.min(totalDuration, 0xffffffff));
    for (let i = 0; i < 8; i++) content.push(0);
    putU16(content, 0);
    putU16(content, 0);
    putU16(content, 0x0100);
    putU16(content, 0);
    for (const value of [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]) putU32(content, value);
    putU32(content, 0);
    putU32(content, 0);
    const out = [];
    pushFullBox(out, 'tkhd', 0, 7, content);
    return u8FromArray(out);
}

function buildMdhd(totalDuration, timescale) {
    const content = [];
    putU32(content, 0);
    putU32(content, 0);
    putU32(content, timescale);
    putU32(content, Math.min(totalDuration, 0xffffffff));
    putU16(content, 0x55c4);
    putU16(content, 0);
    const out = [];
    pushFullBox(out, 'mdhd', 0, 0, content);
    return u8FromArray(out);
}

function buildHdlr(handlerType) {
    const content = [];
    putU32(content, 0);
    for (let i = 0; i < 4; i++) content.push(handlerType.charCodeAt(i));
    for (let i = 0; i < 12; i++) content.push(0);
    const name = handlerType === 'vide' ? 'VideoHandler' : handlerType === 'soun' ? 'SoundHandler' : 'TextHandler';
    content.push(name.length);
    for (let i = 0; i < name.length; i++) content.push(name.charCodeAt(i));
    content.push(0);
    const out = [];
    pushFullBox(out, 'hdlr', 0, 0, content);
    return u8FromArray(out);
}

function buildDinf() {
    const dref = [];
    putU32(dref, 1);
    putU32(dref, 12);
    dref.push(0x75, 0x72, 0x6c, 0x20);
    putU32(dref, 1);
    const dinf = [];
    pushFullBox(dinf, 'dref', 0, 0, dref);
    return wrapBox('dinf', u8FromArray(dinf));
}

function writeStsd(outArr, stsdContent) {
    if (stsdContent && stsdContent.length > 0) {
        pushBox(outArr, 'stsd', stsdContent);
        return;
    }
    throw new Error('fmp4-to-m4a: missing stsd sample description');
}

function writeStts(outArr, samples) {
    const entries = [];
    for (const sample of samples) {
        const last = entries[entries.length - 1];
        if (last && last.delta === sample.duration) last.count += 1;
        else entries.push({ count: 1, delta: sample.duration });
    }
    const content = [];
    putU32(content, entries.length);
    for (const { count, delta } of entries) {
        putU32(content, count);
        putU32(content, delta);
    }
    pushFullBox(outArr, 'stts', 0, 0, content);
}

function writeCtts(outArr, samples) {
    if (!samples.some((s) => s.compositionTimeOffset !== 0)) return;
    const entries = [];
    for (const sample of samples) {
        const last = entries[entries.length - 1];
        if (last && last.offset === sample.compositionTimeOffset) last.count += 1;
        else entries.push({ count: 1, offset: sample.compositionTimeOffset });
    }
    const version = entries.some((e) => e.offset < 0) ? 1 : 0;
    const content = [];
    putU32(content, entries.length);
    for (const { count, offset } of entries) {
        putU32(content, count);
        if (version === 1) putI32(content, offset);
        else putU32(content, offset >>> 0);
    }
    pushFullBox(outArr, 'ctts', version, 0, content);
}

function ftypM4a() {
    const content = [];
    content.push(0x4d, 0x34, 0x41, 0x20);
    putU32(content, 0);

    const brands = 'M4A mp42isom';
    for (let i = 0; i < brands.length; i++) content.push(brands.charCodeAt(i));
    content.push(0, 0, 0, 0);
    return wrapBox('ftyp', u8FromArray(content));
}

function buildMoovInternal(samples, origData, stsdContent, handlerType) {
    const totalDuration = samples.reduce((sum, s) => sum + (s.duration >>> 0), 0);
    let timescale = handlerType === 'soun' ? 44100 : 90000;

    let origMvhd = null;
    let origTkhd = null;
    let origMdhd = null;
    let origHdlr = null;
    let origSmhd = null;
    let origDinf = null;

    if (origData) {
        if (handlerType === 'soun') {
            timescale =
                extractSampleRateFromStsd(stsdContent) ||
                extractTrackTimescale(origData, handlerType, timescale);
        } else {
            timescale = extractTrackTimescale(origData, handlerType, timescale);
        }
        const moov =
            extractTopLevelBox(origData, 'moov') ||
            (fourccAt(origData, 4) === 'moov' ? origData : null);
        if (moov) {
            origMvhd = findChildBox(moov, 'mvhd', 8);
            const trak = findTrackByHandler(moov, handlerType);
            if (trak) {
                origTkhd = findChildBox(trak, 'tkhd', 8);
                const mdia = findChildBox(trak, 'mdia', 8);
                if (mdia) {
                    origMdhd = findChildBox(mdia, 'mdhd', 8);
                    origHdlr = findChildBox(mdia, 'hdlr', 8);
                    const minf = findChildBox(mdia, 'minf', 8);
                    if (minf) {
                        origSmhd = findChildBox(minf, 'smhd', 8);
                        origDinf = findChildBox(minf, 'dinf', 8);
                    }
                }
            }
        }
    }

    const stblArr = [];
    writeStsd(stblArr, stsdContent);
    writeStts(stblArr, samples);
    writeCtts(stblArr, samples);

    const stsc = [];
    putU32(stsc, 1);
    putU32(stsc, 1);
    putU32(stsc, samples.length);
    putU32(stsc, 1);
    pushFullBox(stblArr, 'stsc', 0, 0, stsc);

    const stsz = [];
    putU32(stsz, 0);
    putU32(stsz, samples.length);
    for (const sample of samples) putU32(stsz, Math.min(sample.size, 0xffffffff));
    pushFullBox(stblArr, 'stsz', 0, 0, stsz);

    const stco = [];
    putU32(stco, 1);
    putU32(stco, 0);
    pushFullBox(stblArr, 'stco', 0, 0, stco);

    const minfBytes = [];
    if (origSmhd) {
        minfBytes.push(origSmhd);
    } else {
        const smhdContent = [];
        putU16(smhdContent, 0);
        putU16(smhdContent, 0);
        const smhd = [];
        pushFullBox(smhd, 'smhd', 0, 0, smhdContent);
        minfBytes.push(u8FromArray(smhd));
    }
    minfBytes.push(origDinf || buildDinf());
    minfBytes.push(wrapBox('stbl', u8FromArray(stblArr)));

    const mdiaBytes = [
        origMdhd ? patchMdhdDuration(origMdhd, totalDuration, timescale) : buildMdhd(totalDuration, timescale),
        origHdlr || buildHdlr(handlerType),
        wrapBox('minf', concatBytes(minfBytes))
    ];
    const trakBytes = [
        origTkhd ? patchTkhdDuration(origTkhd, totalDuration) : buildTkhd(totalDuration),
        wrapBox('mdia', concatBytes(mdiaBytes))
    ];

    const moovPayload = concatBytes([
        origMvhd ? patchMvhdDuration(origMvhd, totalDuration, timescale) : buildMvhd(totalDuration, timescale),
        wrapBox('trak', concatBytes(trakBytes)),
        buildUdta()
    ]);
    return wrapBox('moov', moovPayload);
}

function buildDecryptedTrackMoov(samples, moovData, ftypData) {
    const preferred = preferredSampleDescriptionIndex(samples);
    const origData = concatBytes([ftypData || new Uint8Array(0), moovData]);
    const stsd = extractStsdContent(origData, preferred, 'soun');
    if (!stsd) throw new Error('fmp4-to-m4a: unable to extract stsd');
    return buildMoovInternal(samples, origData, stsd, 'soun');
}

export function remuxFragmentedMp4ToProgressiveM4a(input) {
    const data = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (data.length < 16) throw new Error('fmp4-to-m4a: buffer too small');

    const boxes = scanTopLevelBoxes(data);
    const hasMoof = boxes.some((b) => b.typ === 'moof');
    if (!hasMoof) {
        return data.slice();
    }

    const { samples, moovData, ftypData } = extractAudioSamples(data);
    if (!samples.length) throw new Error('fmp4-to-m4a: no audio samples found');

    const payload = concatBytes(samples.map((s) => s.data));
    const ftyp = ftypM4a();
    let moov = buildDecryptedTrackMoov(samples, moovData, ftypData);
    const mdatDataOffset = ftyp.length + moov.length + 8;
    moov = patchMoovFirstTrakChunkOffset(moov, mdatDataOffset);

    const mdatHeader = [];
    const mdatSize = payload.length + 8;
    if (mdatSize > 0xffffffff) throw new Error('fmp4-to-m4a: mdat too large');
    putU32(mdatHeader, mdatSize);
    mdatHeader.push(0x6d, 0x64, 0x61, 0x74);

    return concatBytes([ftyp, moov, u8FromArray(mdatHeader), payload]);
}

export default remuxFragmentedMp4ToProgressiveM4a;
