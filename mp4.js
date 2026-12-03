import { Atom, Atoms, AtomError, CONTAINERS } from './atom.js';
import { concatBuffers, packInt32BE, packInt64BE, encodeString, decodeString, latin1Encode, latin1Decode, parseFullAtom, renderFullAtom } from './utils.js';

export const AtomDataType = Object.freeze({
    IMPLICIT: 0,
    UTF8: 1,
    UTF16: 2,
    JPEG: 13,
    PNG: 14,
    INTEGER: 21,
});

export class MP4Cover {
    static FORMAT_JPEG = AtomDataType.JPEG;
    static FORMAT_PNG = AtomDataType.PNG;

    constructor(data, imageformat = AtomDataType.JPEG) {
        this.data = data instanceof Uint8Array ? data : new Uint8Array(data);
        this.imageformat = imageformat;
    }
}

export class MP4FreeForm {

    constructor(data, dataformat = AtomDataType.UTF8, version = 0) {
        if (typeof data === 'string') {
            this.data = encodeString(data);
        } else {
            this.data = data instanceof Uint8Array ? data : new Uint8Array(data);
        }
        this.dataformat = dataformat;
        this.version = version;
    }
}

function nameToKey(nameBytes) {

    return nameBytes;
}

function keyToNameBytes(key) {
    const bytes = new Uint8Array(key.length);
    for (let i = 0; i < key.length; i++) {
        bytes[i] = key.charCodeAt(i) & 0xFF;
    }
    return bytes;
}

function keyToName4(key) {
    return key.substring(0, 4);
}

function readUint32BE(data, offset) {
    return ((data[offset] << 24) | (data[offset+1] << 16) | (data[offset+2] << 8) | data[offset+3]) >>> 0;
}

function readInt32BE(data, offset) {
    return (data[offset] << 24) | (data[offset+1] << 16) | (data[offset+2] << 8) | data[offset+3];
}

function readUint16BE(data, offset) {
    return (data[offset] << 8) | data[offset+1];
}

function readInt16BE(data, offset) {
    const val = (data[offset] << 8) | data[offset+1];
    return val > 0x7FFF ? val - 0x10000 : val;
}

function readInt8(data, offset) {
    const val = data[offset];
    return val > 0x7F ? val - 0x100 : val;
}

function writeUint32BE(value) {
    return new Uint8Array([(value >>> 24) & 0xFF, (value >>> 16) & 0xFF, (value >>> 8) & 0xFF, value & 0xFF]);
}

function writeInt16BE(value) {
    return new Uint8Array([(value >>> 8) & 0xFF, value & 0xFF]);
}

function writeInt32BE(value) {
    return new Uint8Array([(value >>> 24) & 0xFF, (value >>> 16) & 0xFF, (value >>> 8) & 0xFF, value & 0xFF]);
}

function writeInt64BE(value) {

    const hi = Math.floor(value / 0x100000000);
    const lo = value >>> 0;
    return new Uint8Array([
        (hi >>> 24) & 0xFF, (hi >>> 16) & 0xFF, (hi >>> 8) & 0xFF, hi & 0xFF,
        (lo >>> 24) & 0xFF, (lo >>> 16) & 0xFF, (lo >>> 8) & 0xFF, lo & 0xFF
    ]);
}

function readInt64BE(data, offset) {
    const dv = new DataView(data.buffer, data.byteOffset + offset, 8);
    return Number(dv.getBigInt64(0, false));
}

function readUint64BE(data, offset) {
    const dv = new DataView(data.buffer, data.byteOffset + offset, 8);
    return Number(dv.getBigUint64(0, false));
}

const TAG_SORT_ORDER = [
    "\xa9nam", "\xa9ART", "\xa9wrt", "\xa9alb",
    "\xa9gen", "gnre", "trkn", "disk",
    "\xa9day", "cpil", "pgap", "pcst", "tmpo",
    "\xa9too", "----", "covr", "\xa9lyr"
];

const _TAG_SORT_MAP = Object.fromEntries(TAG_SORT_ORDER.map((k, i) => [k, i]));

function itemSortKey(key, value) {
    const prefix = key.substring(0, 4);
    const primary = prefix in _TAG_SORT_MAP ? _TAG_SORT_MAP[prefix] : TAG_SORT_ORDER.length;

    const reprStr = JSON.stringify(value);
    return [primary, reprStr.length, reprStr];
}

function compareItemSortKeys(a, b) {

    if (a[0] !== b[0]) return a[0] - b[0];
    if (a[1] !== b[1]) return a[1] - b[1];
    if (a[2] < b[2]) return -1;
    if (a[2] > b[2]) return 1;
    return 0;
}

const TEXT_ATOMS = new Set([
    "\xa9nam", "\xa9alb", "\xa9ART", "aART", "\xa9wrt",
    "\xa9day", "\xa9cmt", "desc", "purd", "\xa9grp",
    "\xa9gen", "\xa9lyr", "catg", "keyw", "\xa9too",
    "cprt", "soal", "soaa", "soar", "sonm", "soco",
    "sosn", "tvsh", "purl", "egid",
    "\xa9wrk", "\xa9mvn"
]);

const BOOL_ATOMS = new Set(["cpil", "pgap", "pcst"]);

const PAIR_ATOMS = { "trkn": true, "disk": false };

const INTEGER_ATOMS = {
    "plID": 8, "cnID": 4, "geID": 4, "atID": 4, "sfID": 4, "cmID": 4, "akID": 1,
    "tvsn": 4, "tves": 4, "tmpo": 2,
    "\xa9mvi": 2, "\xa9mvc": 2,
    "shwm": 1, "stik": 1, "hdvd": 1, "rtng": 1,
};

export class MP4 {

    constructor(buffer) {
        if (buffer instanceof ArrayBuffer) {
            this._buffer = new Uint8Array(buffer);
        } else {
            this._buffer = buffer;
        }
        this.tags = {};
        this._failedAtoms = {};
        this._atoms = new Atoms(this._buffer);
        this._loadTags();
    }

    _loadTags() {
        let ilst;
        try {
            const path = this._atoms.path("moov", "udta", "meta", "ilst");
            ilst = path[path.length - 1];
        } catch {

            return;
        }

        for (const atom of ilst.children) {
            const data = atom.read();
            try {
                if (atom.name === "----") {
                    this._parseFreeform(atom, data);
                } else if (TEXT_ATOMS.has(atom.name)) {
                    this._parseText(atom, data, true);
                } else if (BOOL_ATOMS.has(atom.name)) {
                    this._parseBool(atom, data);
                } else if (atom.name in PAIR_ATOMS) {
                    this._parsePair(atom, data);
                } else if (atom.name in INTEGER_ATOMS) {
                    this._parseInteger(atom, data);
                } else if (atom.name === "covr") {
                    this._parseCover(atom, data);
                } else {

                    this._parseText(atom, data, false);
                }
            } catch (e) {

                const key = nameToKey(atom.name);
                if (!this._failedAtoms[key]) this._failedAtoms[key] = [];
                this._failedAtoms[key].push(data);
            }
        }
    }

    *_parseDataAtoms(atom, data) {
        let pos = 0;
        while (pos < atom.length - 8) {
            if (pos + 12 > data.length) throw new Error(`truncated atom ${atom.name}`);
            const length = readUint32BE(data, pos);
            const name = latin1Decode(data.subarray(pos + 4, pos + 8));
            if (length < 1) throw new Error(`atom ${atom.name} has a length of zero`);
            const version = data[pos + 8];
            const flags = readUint32BE(new Uint8Array([0, data[pos + 9], data[pos + 10], data[pos + 11]]), 0);
            if (name !== "data") throw new Error(`unexpected atom ${name} inside ${atom.name}`);
            const chunk = data.subarray(pos + 16, pos + length);
            if (chunk.length !== length - 16) throw new Error(`truncated atom ${atom.name}`);
            yield { version, flags, chunk };
            pos += length;
        }
    }

    _parseText(atom, data, implicit) {
        const values = [];
        for (const { version, flags, chunk } of this._parseDataAtoms(atom, data)) {
            if (implicit) {
                if (flags !== AtomDataType.IMPLICIT && flags !== AtomDataType.UTF8) {
                    throw new Error(`Unknown atom type ${flags} for ${atom.name}`);
                }
            } else {
                if (flags !== AtomDataType.UTF8) {
                    throw new Error(`${atom.name} is not text, ignore`);
                }
            }
            values.push(new TextDecoder().decode(chunk));
        }
        const key = nameToKey(atom.name);
        if (!this.tags[key]) this.tags[key] = [];
        this.tags[key].push(...values);
    }

    _parseBool(atom, data) {
        for (const { version, flags, chunk } of this._parseDataAtoms(atom, data)) {
            if (chunk.length !== 1) throw new Error("invalid bool");
            this.tags[nameToKey(atom.name)] = !!chunk[0];
        }
    }

    _parsePair(atom, data) {
        const values = [];
        for (const { version, flags, chunk } of this._parseDataAtoms(atom, data)) {
            const track = readUint16BE(chunk, 2);
            const total = readUint16BE(chunk, 4);
            values.push([track, total]);
        }
        const key = nameToKey(atom.name);
        if (!this.tags[key]) this.tags[key] = [];
        this.tags[key].push(...values);
    }

    _parseInteger(atom, data) {
        const values = [];
        for (const { version, flags, chunk } of this._parseDataAtoms(atom, data)) {
            if (version !== 0) throw new Error("unsupported version");
            if (flags !== AtomDataType.IMPLICIT && flags !== AtomDataType.INTEGER) {
                throw new Error("unsupported type");
            }
            let value;
            switch (chunk.length) {
                case 1: value = readInt8(chunk, 0); break;
                case 2: value = readInt16BE(chunk, 0); break;
                case 3: value = (readInt32BE(new Uint8Array([chunk[0], chunk[1], chunk[2], 0]), 0)) >> 8; break;
                case 4: value = readInt32BE(chunk, 0); break;
                case 8: value = readInt64BE(chunk, 0); break;
                default: throw new Error(`invalid value size ${chunk.length}`);
            }
            values.push(value);
        }
        const key = nameToKey(atom.name);
        if (!this.tags[key]) this.tags[key] = [];
        this.tags[key].push(...values);
    }

    _parseCover(atom, data) {
        const values = [];
        let pos = 0;
        while (pos < atom.length - 8) {
            if (pos + 12 > data.length) break;
            const length = readUint32BE(data, pos);
            const name = latin1Decode(data.subarray(pos + 4, pos + 8));
            const imageformat = readUint32BE(data, pos + 8);
            if (name !== "data") {
                if (name === "name") { pos += length; continue; }
                throw new Error(`unexpected atom ${name} inside 'covr'`);
            }
            if (length < 1) throw new Error(`atom ${atom.name} has a length of zero`);
            const fmt = (imageformat === MP4Cover.FORMAT_JPEG || imageformat === MP4Cover.FORMAT_PNG)
                ? imageformat : MP4Cover.FORMAT_JPEG;
            values.push(new MP4Cover(data.slice(pos + 16, pos + length), fmt));
            pos += length;
        }
        const key = nameToKey(atom.name);
        if (!this.tags[key]) this.tags[key] = [];
        this.tags[key].push(...values);
    }

    _parseFreeform(atom, data) {

        const meanLength = readUint32BE(data, 0);
        const mean = new TextDecoder().decode(data.subarray(12, meanLength));
        let pos = meanLength;

        const nameLength = readUint32BE(data, pos);
        const name = new TextDecoder().decode(data.subarray(pos + 12, pos + nameLength));
        pos += nameLength;

        const values = [];
        while (pos < atom.length - 8) {
            const length = readUint32BE(data, pos);
            const atomName = latin1Decode(data.subarray(pos + 4, pos + 8));
            if (atomName !== "data") throw new Error(`unexpected atom ${atomName} inside ${atom.name}`);
            if (length < 1) throw new Error(`atom ${atom.name} has a length of zero`);
            const version = data[pos + 8];
            const flags = readUint32BE(new Uint8Array([0, data[pos + 9], data[pos + 10], data[pos + 11]]), 0);
            values.push(new MP4FreeForm(data.slice(pos + 16, pos + length), flags, version));
            pos += length;
        }
        const key = `----:${mean}:${name}`;
        if (!this.tags[key]) this.tags[key] = [];
        this.tags[key].push(...values);
    }

    _renderData(key, version, flags, valueChunks) {
        const name4 = keyToName4(key);
        const dataAtoms = valueChunks.map(chunk => {
            const header = new Uint8Array(8);
            new DataView(header.buffer).setUint32(0, (version << 24) | flags, false);

            return Atom.render("data", concatBuffers(header, chunk));
        });
        return Atom.render(name4, concatBuffers(...dataAtoms));
    }

    _renderText(key, value) {
        const values = typeof value === 'string' ? [value] : value;
        const encoded = values.map(v => {
            if (typeof v !== 'string') throw new TypeError(`${v} not string`);
            return encodeString(v);
        });
        return this._renderData(key, 0, AtomDataType.UTF8, encoded);
    }

    _renderBool(key, value) {
        return this._renderData(key, 0, AtomDataType.INTEGER, [new Uint8Array([value ? 1 : 0])]);
    }

    _renderPair(key, value, trailing = true) {
        const data = value.map(v => {
            const [track, total] = v;
            if (track < 0 || track >= 0x10000 || total < 0 || total >= 0x10000) {
                throw new Error(`invalid numeric pair [${track}, ${total}]`);
            }
            if (trailing) {

                const buf = new Uint8Array(8);
                new DataView(buf.buffer).setUint16(2, track, false);
                new DataView(buf.buffer).setUint16(4, total, false);
                return buf;
            } else {

                const buf = new Uint8Array(6);
                new DataView(buf.buffer).setUint16(2, track, false);
                new DataView(buf.buffer).setUint16(4, total, false);
                return buf;
            }
        });
        return this._renderData(key, 0, AtomDataType.IMPLICIT, data);
    }

    _renderInteger(key, value, minBytes) {
        const values = Array.isArray(value) ? value : [value];
        const dataList = values.map(v => {
            if (v >= -128 && v <= 127 && minBytes <= 1) {
                return new Uint8Array([v & 0xFF]);
            } else if (v >= -32768 && v <= 32767 && minBytes <= 2) {
                return writeInt16BE(v);
            } else if (v >= -2147483648 && v <= 2147483647 && minBytes <= 4) {
                return writeInt32BE(v);
            } else if (minBytes <= 8) {
                return writeInt64BE(v);
            }
            throw new Error(`value out of range: ${v}`);
        });
        return this._renderData(key, 0, AtomDataType.INTEGER, dataList);
    }

    _renderCover(key, value) {
        const dataAtoms = value.map(cover => {
            let imageformat = MP4Cover.FORMAT_JPEG;
            let coverBytes;
            if (cover instanceof MP4Cover) {
                imageformat = cover.imageformat;
                coverBytes = cover.data;
            } else if (cover instanceof Uint8Array) {
                coverBytes = cover;
            } else {
                coverBytes = new Uint8Array(cover);
            }
            const header = new Uint8Array(8);
            new DataView(header.buffer).setUint32(0, imageformat, false);

            return Atom.render("data", concatBuffers(header, coverBytes));
        });
        return Atom.render(keyToName4(key), concatBuffers(...dataAtoms));
    }

    _renderFreeform(key, value) {
        const values = Array.isArray(value) ? value : [value];
        const parts = key.split(":");

        const mean = parts[1];
        const name = parts.slice(2).join(":");

        const meanBytes = encodeString(mean);
        const meanAtomData = concatBuffers(writeUint32BE(meanBytes.length + 12), latin1Encode("mean"), new Uint8Array(4), meanBytes);

        const nameBytes = encodeString(name);
        const nameAtomData = concatBuffers(writeUint32BE(nameBytes.length + 12), latin1Encode("name"), new Uint8Array(4), nameBytes);

        let dataPayload = new Uint8Array(0);
        for (const v of values) {
            let flags = AtomDataType.UTF8;
            let version = 0;
            let vBytes;
            if (v instanceof MP4FreeForm) {
                flags = v.dataformat;
                version = v.version;
                vBytes = v.data;
            } else if (typeof v === 'string') {
                vBytes = encodeString(v);
            } else if (v instanceof Uint8Array) {
                vBytes = v;
            } else {
                vBytes = new Uint8Array(v);
            }

            const dataHeader = new Uint8Array(8);
            new DataView(dataHeader.buffer).setUint32(0, (version << 24) | flags, false);

            const size = vBytes.length + 16;
            const sizeBytes = writeUint32BE(size);
            dataPayload = concatBuffers(dataPayload, sizeBytes, latin1Encode("data"), dataHeader, vBytes);
        }

        return Atom.render("----", concatBuffers(meanAtomData, nameAtomData, dataPayload));
    }

    _renderTag(key, value) {
        const name4 = key.substring(0, 4);

        if (name4 === "----") {
            return this._renderFreeform(key, value);
        } else if (name4 === "covr") {
            return this._renderCover(key, value);
        } else if (BOOL_ATOMS.has(name4)) {
            return this._renderBool(key, value);
        } else if (name4 in PAIR_ATOMS) {
            return this._renderPair(key, value, PAIR_ATOMS[name4]);
        } else if (name4 in INTEGER_ATOMS) {
            return this._renderInteger(key, value, INTEGER_ATOMS[name4]);
        } else {

            return this._renderText(key, value);
        }
    }

    save() {

        const entries = Object.entries(this.tags);

        entries.sort((a, b) => {
            const ka = itemSortKey(a[0], a[1]);
            const kb = itemSortKey(b[0], b[1]);
            return compareItemSortKeys(ka, kb);
        });

        const renderedAtoms = [];
        for (const [key, value] of entries) {
            try {
                renderedAtoms.push(this._renderTag(key, value));
            } catch (e) {
                console.warn(`MP4 tag render warning for key "${key}":`, e.message);
            }
        }

        for (const [key, chunks] of Object.entries(this._failedAtoms)) {
            if (key in this.tags && key.substring(0, 4) !== "----") continue;
            for (const data of chunks) {
                renderedAtoms.push(Atom.render(keyToName4(key), data));
            }
        }

        const ilstPayload = concatBuffers(...renderedAtoms);
        const ilstAtom = Atom.render("ilst", ilstPayload);

        let buffer = new Uint8Array(this._buffer);
        let atoms = new Atoms(buffer);

        let existingPath;
        try {
            existingPath = atoms.path("moov", "udta", "meta", "ilst");
        } catch {
            existingPath = null;
        }

        if (existingPath) {
            buffer = this._saveExisting(buffer, atoms, existingPath, ilstAtom);
        } else {
            buffer = this._saveNew(buffer, atoms, ilstAtom);
        }

        this._buffer = buffer;
        this._atoms = new Atoms(buffer);
        return buffer;
    }

    _saveNew(buffer, atoms, ilstData) {

        const hdlrPayload = concatBuffers(
            new Uint8Array(8),
            latin1Encode("mdirappl"),
            new Uint8Array(9)
        );
        const hdlr = Atom.render("hdlr", hdlrPayload);

        let insertPath;
        try {
            insertPath = atoms.path("moov", "udta");
        } catch {
            insertPath = atoms.path("moov");
        }

        const parentAtom = insertPath[insertPath.length - 1];
        const offset = parentAtom._dataoffset;

        const contentSize = buffer.length - offset;
        const paddingSize = this._getDefaultPadding(-ilstData.length, contentSize);

        const free = Atom.render("free", new Uint8Array(paddingSize));
        const metaData = concatBuffers(new Uint8Array(4), hdlr, ilstData, free);
        const meta = Atom.render("meta", metaData);

        let dataToInsert;
        if (parentAtom.name !== "udta") {
            dataToInsert = Atom.render("udta", meta);
        } else {
            dataToInsert = meta;
        }

        buffer = this._insertBytes(buffer, dataToInsert, offset);

        buffer = this._updateParents(buffer, insertPath, dataToInsert.length);

        const freshAtoms = new Atoms(buffer);
        buffer = this._updateOffsets(buffer, freshAtoms, dataToInsert.length, offset);

        return buffer;
    }

    _saveExisting(buffer, atoms, path, ilstData) {
        const ilst = path[path.length - 1];
        let offset = ilst.offset;
        let length = ilst.length;

        const meta = path[path.length - 2];
        const ilstIndex = meta.children.indexOf(ilst);
        let freeAtom = null;

        if (ilstIndex > 0 && meta.children[ilstIndex - 1].name === "free") {
            freeAtom = meta.children[ilstIndex - 1];
        } else if (ilstIndex + 1 < meta.children.length && meta.children[ilstIndex + 1].name === "free") {
            freeAtom = meta.children[ilstIndex + 1];
        }

        if (freeAtom) {
            offset = Math.min(offset, freeAtom.offset);
            length += freeAtom.length;
        }

        const paddingOverhead = 8;
        const contentSize = buffer.length - (offset + length);
        const rawPaddingSize = length - (ilstData.length + paddingOverhead);
        const newPadding = this._getDefaultPadding(rawPaddingSize, contentSize);

        const freeData = Atom.render("free", new Uint8Array(Math.min(newPadding, 0xFFFFFFFF)));
        const newData = concatBuffers(ilstData, freeData);

        const delta = newData.length - length;

        buffer = this._replaceBytes(buffer, offset, length, newData);

        buffer = this._updateParents(buffer, path.slice(0, -1), delta);

        const freshAtoms = new Atoms(buffer);
        buffer = this._updateOffsets(buffer, freshAtoms, delta, offset);

        return buffer;
    }

    _insertBytes(buffer, data, offset) {
        const before = buffer.subarray(0, offset);
        const after = buffer.subarray(offset);
        return concatBuffers(before, data, after);
    }

    _replaceBytes(buffer, offset, oldLength, newData) {
        const before = buffer.subarray(0, offset);
        const after = buffer.subarray(offset + oldLength);
        return concatBuffers(before, newData, after);
    }

    _updateParents(buffer, path, delta) {
        if (delta === 0) return buffer;

        for (const atom of path) {
            const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            const size = dv.getUint32(atom.offset, false);

            if (size === 1) {

                const bigSize = Number(dv.getBigUint64(atom.offset + 8, false));
                dv.setBigUint64(atom.offset + 8, BigInt(bigSize + delta), false);
            } else {

                dv.setUint32(atom.offset, size + delta, false);
            }
        }
        return buffer;
    }

    _updateOffsets(buffer, atoms, delta, offset) {
        if (delta === 0) return buffer;

        let moov;
        try {
            moov = atoms.getChild(["moov"]);
        } catch {
            return buffer;
        }

        for (const stcoAtom of moov.findall("stco", true)) {
            buffer = this._updateOffsetTable(buffer, stcoAtom, delta, offset, 4);
        }

        for (const co64Atom of moov.findall("co64", true)) {
            buffer = this._updateOffsetTable(buffer, co64Atom, delta, offset, 8);
        }

        for (const topAtom of atoms.atoms) {
            if (topAtom.name !== "moof") continue;
            for (const tfhdAtom of topAtom.findall("tfhd", true)) {
                buffer = this._updateTfhd(buffer, tfhdAtom, delta, offset);
            }
        }

        return buffer;
    }

    _updateOffsetTable(buffer, atom, delta, insertOffset, bytesPerEntry) {

        const dataStart = atom._dataoffset;
        const data = buffer.subarray(dataStart, dataStart + atom.datalength);

        if (data.length < 8) return buffer;

        const entryCount = readUint32BE(data, 4);
        const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

        const entriesStart = dataStart + 8;

        for (let i = 0; i < entryCount; i++) {
            const entryOffset = entriesStart + i * bytesPerEntry;

            if (bytesPerEntry === 4) {
                const o = dv.getUint32(entryOffset, false);
                if (o > insertOffset) {
                    dv.setUint32(entryOffset, o + delta, false);
                }
            } else {
                const o = Number(dv.getBigUint64(entryOffset, false));
                if (o > insertOffset) {
                    dv.setBigUint64(entryOffset, BigInt(o + delta), false);
                }
            }
        }

        return buffer;
    }

    _updateTfhd(buffer, atom, delta, insertOffset) {

        const dataStart = atom._dataoffset;
        const data = buffer.subarray(dataStart, dataStart + atom.datalength);

        if (data.length < 8) return buffer;

        const flags = readUint32BE(new Uint8Array([0, data[0], data[1], data[2]]), 0);
        if (flags & 1) {
            const baseOffsetPos = dataStart + 8;
            const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            const o = Number(dv.getBigUint64(baseOffsetPos, false));
            if (o > insertOffset) {
                dv.setBigUint64(baseOffsetPos, BigInt(o + delta), false);
            }
        }

        return buffer;
    }

    _getDefaultPadding(padding, contentSize) {
        const high = 1024 * 10 + Math.floor(contentSize / 100);
        const low  = 1024 + Math.floor(contentSize / 1000);

        if (padding >= 0) {

            if (padding > high) {

                return low;
            }

            return padding;
        } else {

            return low;
        }
    }

    clear() {
        this.tags = {};
        this._failedAtoms = {};
    }

    deleteTag(key) {
        delete this.tags[key];
    }
}
