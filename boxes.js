import { Atoms, Atom } from './atom.js';
import { concatBuffers, latin1Decode } from './utils.js';

const SAMPLE_ENTRY_BOX_TYPES = ['dmix', 'udc2', 'udi2', 'udex', 'sbtd'];

const TRAK_UDTA_BOX_TYPES = ['ludt'];

const AUDIO_SAMPLE_ENTRY_HEADER = 36;
const AUDIO_SAMPLE_ENTRY_V1_EXTRA = 16;
const AUDIO_SAMPLE_ENTRY_V2_EXTRA = 36;

function toU8(buffer) {
    if (buffer instanceof Uint8Array) return buffer;
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    if (buffer && buffer.buffer instanceof ArrayBuffer) {
        return new Uint8Array(buffer.buffer, buffer.byteOffset || 0, buffer.byteLength);
    }
    return null;
}

function readU32(u8, offset) {
    return ((u8[offset] << 24) | (u8[offset + 1] << 16) | (u8[offset + 2] << 8) | u8[offset + 3]) >>> 0;
}

function fourcc(u8, offset) {
    return latin1Decode(u8.subarray(offset, offset + 4));
}

function firstSampleEntry(u8, stsdAtom) {
    const payload = stsdAtom._dataoffset;
    if (payload + 8 > stsdAtom.offset + stsdAtom.length) return null;
    if (readU32(u8, payload + 4) < 1) return null;

    const offset = payload + 8;
    const size = readU32(u8, offset);
    const end = offset + size;
    if (size < AUDIO_SAMPLE_ENTRY_HEADER || end > stsdAtom.offset + stsdAtom.length) return null;

    const version = (u8[offset + 16] << 8) | u8[offset + 17];
    let childrenStart = offset + AUDIO_SAMPLE_ENTRY_HEADER;
    if (version === 1) childrenStart += AUDIO_SAMPLE_ENTRY_V1_EXTRA;
    else if (version === 2) childrenStart += AUDIO_SAMPLE_ENTRY_V2_EXTRA;
    if (childrenStart > end) return null;

    return { offset, end, format: fourcc(u8, offset + 4), childrenStart };
}

function sampleEntryChildren(u8, entry) {
    const children = [];
    let p = entry.childrenStart;
    while (p + 8 <= entry.end) {
        const size = readU32(u8, p);
        if (size < 8 || p + size > entry.end) break;
        children.push({ type: fourcc(u8, p + 4), offset: p, size });
        p += size;
    }
    return children;
}

function tryGetChild(atom, names) {
    try {
        return atom.getChild(names);
    } catch {
        return null;
    }
}

function findAudioTrak(u8, moov) {
    const traks = moov.findall('trak');
    for (const trak of traks) {
        const hdlr = tryGetChild(trak, ['mdia', 'hdlr']);

        if (hdlr && fourcc(u8, hdlr._dataoffset + 8) === 'soun') return trak;
    }
    return traks[0] || null;
}

function locateAudio(u8) {
    const atoms = new Atoms(u8);
    const moov = atoms.getChild(['moov']);
    const trak = findAudioTrak(u8, moov);
    if (!trak) return null;
    const stbl = tryGetChild(trak, ['mdia', 'minf', 'stbl']);
    const stsd = stbl ? tryGetChild(stbl, ['stsd']) : null;
    if (!stsd) return null;
    const entry = firstSampleEntry(u8, stsd);
    if (!entry) return null;
    const minf = trak.getChild(['mdia', 'minf']);
    const mdia = trak.getChild(['mdia']);
    return { atoms, moov, trak, mdia, minf, stbl, stsd, entry };
}

function entryFormat(u8, entry) {
    if (entry.format !== 'enca' && entry.format !== 'encv') return entry.format;
    for (const child of sampleEntryChildren(u8, entry)) {
        if (child.type !== 'sinf') continue;

        let p = child.offset + 8;
        const end = child.offset + child.size;
        while (p + 8 <= end) {
            const size = readU32(u8, p);
            if (size < 8 || p + size > end) break;
            if (fourcc(u8, p + 4) === 'frma') return fourcc(u8, p + 8);
            p += size;
        }
    }
    return entry.format;
}

export function readAudioBoxes(buffer) {
    const u8 = toU8(buffer);
    if (!u8 || u8.length < 32) return null;

    let located;
    try {
        located = locateAudio(u8);
    } catch {
        return null;
    }
    if (!located) return null;

    const sampleEntry = [];
    const wanted = new Set(SAMPLE_ENTRY_BOX_TYPES);
    for (const child of sampleEntryChildren(u8, located.entry)) {
        if (!wanted.has(child.type)) continue;
        sampleEntry.push({ type: child.type, bytes: u8.slice(child.offset, child.offset + child.size) });
    }

    const trakUdta = [];
    const udta = tryGetChild(located.trak, ['udta']);
    if (udta && udta.children) {
        for (const child of udta.children) {
            if (!TRAK_UDTA_BOX_TYPES.includes(child.name)) continue;
            trakUdta.push({ type: child.name, bytes: u8.slice(child.offset, child.offset + child.length) });
        }
    }

    if (!sampleEntry.length && !trakUdta.length) return null;
    return { format: entryFormat(u8, located.entry), sampleEntry, trakUdta };
}

function growBox(u8, boxOffset, delta) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const size = dv.getUint32(boxOffset, false);
    if (size === 1) {
        dv.setBigUint64(boxOffset + 8, dv.getBigUint64(boxOffset + 8, false) + BigInt(delta), false);
    } else {
        dv.setUint32(boxOffset, size + delta, false);
    }
}

function shiftChunkOffsets(u8, insertOffset, delta) {
    let moov;
    try {
        moov = new Atoms(u8).getChild(['moov']);
    } catch {
        return;
    }
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    for (const [name, width] of [['stco', 4], ['co64', 8]]) {
        for (const table of moov.findall(name, true)) {
            const start = table._dataoffset;
            if (table.datalength < 8) continue;
            const count = readU32(u8, start + 4);
            const entries = start + 8;
            if (entries + count * width > start + table.datalength) continue;
            for (let i = 0; i < count; i++) {
                const at = entries + i * width;
                if (width === 4) {
                    const value = dv.getUint32(at, false);
                    if (value > insertOffset) dv.setUint32(at, value + delta, false);
                } else {
                    const value = dv.getBigUint64(at, false);
                    if (value > BigInt(insertOffset)) dv.setBigUint64(at, value + BigInt(delta), false);
                }
            }
        }
    }
}

function spliceIn(u8, insertOffset, payload, ancestorOffsets) {
    const out = concatBuffers(u8.subarray(0, insertOffset), payload, u8.subarray(insertOffset));
    for (const offset of ancestorOffsets) growBox(out, offset, payload.length);
    shiftChunkOffsets(out, insertOffset, payload.length);
    return out;
}

export function restoreAudioBoxes(buffer, boxes) {
    let u8 = toU8(buffer);
    if (!u8) return buffer;
    if (!boxes || (!boxes.sampleEntry?.length && !boxes.trakUdta?.length)) return u8;

    try {

        const top = new Atoms(u8);
        if (top.atoms.some((atom) => atom.name === 'moof')) return u8;

        const target = locateAudio(u8);
        if (!target) return u8;
        if (boxes.format && entryFormat(u8, target.entry) !== boxes.format) return u8;

        u8 = restoreSampleEntryBoxes(u8, boxes);
        u8 = restoreTrakUdtaBoxes(u8, boxes);
        return u8;
    } catch (error) {
        console.warn('restoreAudioBoxes: skipped:', error?.message || error);
        return toU8(buffer);
    }
}

function restoreSampleEntryBoxes(u8, boxes) {
    if (!boxes.sampleEntry?.length) return u8;

    const located = locateAudio(u8);
    if (!located) return u8;

    const present = new Set(sampleEntryChildren(u8, located.entry).map((c) => c.type));
    const missing = boxes.sampleEntry.filter((box) => !present.has(box.type));
    if (!missing.length) return u8;

    return spliceIn(u8, located.entry.end, concatBuffers(...missing.map((box) => box.bytes)), [
        located.entry.offset,
        located.stsd.offset,
        located.stbl.offset,
        located.minf.offset,
        located.mdia.offset,
        located.trak.offset,
        located.moov.offset,
    ]);
}

function restoreTrakUdtaBoxes(u8, boxes) {
    if (!boxes.trakUdta?.length) return u8;

    const located = locateAudio(u8);
    if (!located) return u8;

    const udta = tryGetChild(located.trak, ['udta']);
    if (udta) {
        const present = new Set((udta.children || []).map((child) => child.name));
        const missing = boxes.trakUdta.filter((box) => !present.has(box.type));
        if (!missing.length) return u8;

        return spliceIn(u8, udta.offset + udta.length, concatBuffers(...missing.map((box) => box.bytes)), [
            udta.offset,
            located.trak.offset,
            located.moov.offset,
        ]);
    }

    const payload = Atom.render('udta', concatBuffers(...boxes.trakUdta.map((box) => box.bytes)));
    return spliceIn(u8, located.trak.offset + located.trak.length, payload, [
        located.trak.offset,
        located.moov.offset,
    ]);
}

export function describeAudioBoxes(boxes) {
    if (!boxes) return null;
    const names = [
        ...(boxes.sampleEntry || []).map((box) => box.type),
        ...(boxes.trakUdta || []).map((box) => box.type),
    ];
    if (!names.length) return null;
    const bytes = [...(boxes.sampleEntry || []), ...(boxes.trakUdta || [])]
        .reduce((total, box) => total + box.bytes.length, 0);
    return `${names.join(', ')} (${bytes} bytes)`;
}
