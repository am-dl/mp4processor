import { latin1Decode, latin1Encode, concatBuffers, packInt32BE, packInt64BE } from './utils.js';

export const CONTAINERS = ["moov", "udta", "trak", "mdia", "meta", "ilst", "stbl", "minf", "moof", "traf"];
export const SKIP_SIZE = { "meta": 4 };

export class AtomError extends Error {
    constructor(message) {
        super(message);
        this.name = "AtomError";
    }
}

export class Atom {
    constructor(buffer, offset, level = 0) {
        this.children = null;
        this.offset = offset;
        this._buffer = buffer;
        this._dataoffset = offset + 8;

        if (offset + 8 > buffer.length) {
            throw new AtomError("truncated data");
        }

        const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        this.length = dv.getUint32(offset, false);
        this.name = latin1Decode(buffer.subarray(offset + 4, offset + 8));

        if (this.length === 1) {
            if (offset + 16 > buffer.length) throw new AtomError("truncated data");
            this.length = Number(dv.getBigUint64(offset + 8, false));
            this._dataoffset += 8;
            if (this.length < 16) throw new AtomError("64 bit atom length can only be 16 and higher");
        } else if (this.length === 0) {
            if (level !== 0) throw new AtomError("only a top-level atom can have zero length");
            this.length = buffer.length - this.offset;
        } else if (this.length < 8) {
            throw new AtomError("atom length can only be 0, 1 or 8 and higher");
        }

        if (CONTAINERS.includes(this.name)) {
            this.children = [];
            let childOffset = this._dataoffset;
            if (SKIP_SIZE[this.name]) {
                childOffset += SKIP_SIZE[this.name];
            }
            while (childOffset < this.offset + this.length) {
                const child = new Atom(buffer, childOffset, level + 1);
                this.children.push(child);
                childOffset += child.length;
            }
        }
    }

    get datalength() {
        return this.length - (this._dataoffset - this.offset);
    }

    read() {
        return this._buffer.subarray(this._dataoffset, this._dataoffset + this.datalength);
    }

    static render(name, data) {
        const size = data.length + 8;
        if (size <= 0xFFFFFFFF) {
            const header = concatBuffers(packInt32BE(size), latin1Encode(name.substring(0, 4)));
            return concatBuffers(header, data);
        } else {
            const header = concatBuffers(packInt32BE(1), latin1Encode(name.substring(0, 4)), packInt64BE(size + 8));
            return concatBuffers(header, data);
        }
    }

    findall(name, recursive = false) {
        let results = [];
        if (this.children !== null) {
            for (const child of this.children) {
                if (child.name === name) results.push(child);
                if (recursive) results.push(...child.findall(name, true));
            }
        }
        return results;
    }

    getChild(names) {
        if (!names || names.length === 0) return this;
        if (this.children === null) throw new Error(`${this.name} is not a container`);

        for (const child of this.children) {
            if (child.name === names[0]) {
                return child.getChild(names.slice(1));
            }
        }
        throw new Error(`${names[0]} not found`);
    }
}

export class Atoms {
    constructor(buffer) {
        this.atoms = [];
        let offset = 0;
        while (offset + 8 <= buffer.length) {
            const atom = new Atom(buffer, offset);
            this.atoms.push(atom);
            offset += atom.length;
        }
    }

    path(...names) {
        let pathList = [this];
        for (const name of names) {
            pathList.push(pathList[pathList.length - 1].getChild([name]));
        }
        return pathList.slice(1);
    }

    has(names) {
        try {
            this.getChild(names);
            return true;
        } catch {
            return false;
        }
    }

    getChild(names) {
        if (typeof names === 'string') names = names.split(".");
        for (const child of this.atoms) {
            if (child.name === names[0]) {
                return child.getChild(names.slice(1));
            }
        }
        throw new Error(`${names[0]} not found`);
    }
}
