export const text = (bytes, at = 0) => String.fromCharCode(...bytes.subarray(at, at + 4));
export const u16 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(at);
export const u32 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at);
export const i32 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(at);
export const u64 = (bytes, at) => {
    const value = u32(bytes, at) * 4294967296 + u32(bytes, at + 4);
    if (!Number.isSafeInteger(value)) throw new Error('Media offset too large');
    return value;
};
export const put32 = (bytes, at, value) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(at, value);
export const put64 = (bytes, at, value) => { put32(bytes, at, Math.floor(value / 4294967296)); put32(bytes, at + 4, value % 4294967296); };
export function concat(...parts) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
}
export function box(type, ...parts) {
    const payload = concat(...parts), out = new Uint8Array(8 + payload.length);
    put32(out, 0, out.length);
    out.set(Array.from(type, char => char.charCodeAt(0)), 4);
    out.set(payload, 8);
    return out;
}
export function full(type, version, ...parts) { return box(type, new Uint8Array([version, 0, 0, 0]), ...parts); }
export function wordArray(values) { const out = new Uint8Array(values.length * 4); values.forEach((v, i) => put32(out, i * 4, v)); return out; }
export function words(...values) { return wordArray(values); }
export function children(bytes, start = 8) {
    const result = [];
    for (let at = start; at < bytes.length;) {
        if (at + 8 > bytes.length) throw new Error('Incomplete media box');
        const raw = u32(bytes, at), header = raw === 1 ? 16 : 8;
        const length = raw === 1 ? u64(bytes, at + 8) : raw || bytes.length - at;
        if (length < header || at + length > bytes.length) throw new Error('Invalid media box');
        result.push({ type: text(bytes, at + 4), at, length, header, bytes: bytes.subarray(at, at + length) });
        at += length;
    }
    return result;
}
export function child(bytes, type, start = 8) {
    const found = children(bytes, start).find(item => item.type === type);
    if (!found) throw new Error('Missing media box: ' + type);
    return found.bytes;
}
export function replace(bytes, replacements, omit = []) {
    const kept = [];
    const left = { ...replacements };
    for (const item of children(bytes)) {
        if (omit.includes(item.type)) continue;
        kept.push(Object.hasOwn(left, item.type) ? left[item.type] : item.bytes);
        delete left[item.type];
    }
    return box(text(bytes, 4), ...kept, ...Object.values(left));
}
export function topBoxes(file) {
    const result = [];
    for (let at = 0; at < file.size;) {
        const head = file.read(at, Math.min(16, file.size - at));
        if (head.length < 8) throw new Error('Incomplete media header');
        const raw = u32(head, 0), header = raw === 1 ? 16 : 8;
        const length = raw === 1 ? u64(head, 8) : raw || file.size - at;
        if (length < header || at + length > file.size) throw new Error('Invalid media length');
        result.push({ type: text(head, 4), at, length, header });
        if (result.length > 20000) throw new Error('Too many media boxes');
        at += length;
    }
    return result;
}

export function readComposition(stbl) {
    const boxes = children(stbl).filter(b => b.type === 'cslg');
    if (boxes.length > 1) throw new Error('Ambiguous composition timing');
    if (!boxes.length) return null;
    const b = boxes[0].bytes, version = b[8], width = version ? 8 : 4;
    if (version > 1 || b.length !== 12 + width * 5 || (u32(b, 8) & 0xffffff)) throw new Error('Unsupported composition timing');
    const view = new DataView(b.buffer, b.byteOffset, b.length);
    const fields = Array.from({ length: 5 }, (_, i) => version ? Number(view.getBigInt64(12 + i * 8)) : i32(b, 12 + i * 4));
    if (fields.some(v => !Number.isSafeInteger(v))) throw new Error('Inexact composition timing');
    return { shift: fields[0], version };
}
export function writeComposition(track) {
    if (!track.composition) return null;
    const shift = track.composition.shift;
    let least = Infinity, greatest = -Infinity, start = Infinity, last = -Infinity, end = -Infinity;
    for (const sample of track.samples) {
        const pts = sample.dts - track.startDts + sample.cts;
        least = Math.min(least, sample.cts); greatest = Math.max(greatest, sample.cts);
        start = Math.min(start, pts);

        if (pts > last) { last = pts; end = pts + sample.duration; }
        else if (pts === last) end = Math.max(end, pts + sample.duration);
    }
    const fields = [shift, least, greatest, start, end];
    if (fields.some(v => !Number.isSafeInteger(v))) throw new Error('Inexact composition timing');
    const wide = track.composition.version === 1 || fields.some(v => v < -0x80000000 || v > 0x7fffffff);
    const payload = new Uint8Array(fields.length * (wide ? 8 : 4)), view = new DataView(payload.buffer);
    fields.forEach((v, i) => wide ? view.setBigInt64(i * 8, BigInt(v)) : view.setInt32(i * 4, v));
    return full('cslg', wide ? 1 : 0, payload);
}

const MAX_ENTRIES = 250000;
function rollBox(container, type) {
    const found = children(container).filter(b => b.type === type && text(b.bytes, 12) === 'roll');
    if (found.length > 1) throw new Error('Ambiguous audio roll groups');
    return found[0]?.bytes;
}
export function readRollDescriptions(container) {
    const b = rollBox(container, 'sgpd');
    if (!b) return null;
    const version = b[8];
    if (version > 2 || (u32(b, 8) & 0xffffff)) throw new Error('Unsupported audio roll groups');
    let at = 16, length = 2, defaultIndex = 0;
    if (version === 1) { length = u32(b, at); at += 4; }
    if (version === 2) { defaultIndex = u32(b, at); at += 4; }
    const count = u32(b, at); at += 4;
    if (count > MAX_ENTRIES || defaultIndex > count || (length !== 0 && length !== 2)) throw new Error('Invalid audio roll descriptions');
    const values = [], view = new DataView(b.buffer, b.byteOffset, b.length);
    for (let i = 0; i < count; i++) {
        const size = length || u32(b, at); if (!length) at += 4;
        if (size !== 2 || at + size > b.length) throw new Error('Invalid audio roll description');
        values.push(view.getInt16(at)); at += size;
    }
    if (at !== b.length) throw new Error('Invalid audio roll descriptions');
    return { values, defaultIndex, version };
}
export function applyRollGroups(track, container, first = 0, fragmented = false) {
    const global = track.rollDescriptions, local = fragmented ? readRollDescriptions(container) : null;
    const mapping = rollBox(container, 'sbgp'), count = track.samples.length - first;
    if (!global && !local && !mapping) return;
    track.hasRollGroups = true;
    track.rollValues ||= new Set();
    for (const descriptions of [global, local]) for (const value of descriptions?.values || []) track.rollValues.add(value);
    const resolve = index => {
        if (!index) return null;

        const source = fragmented && index >= 0x10000 ? local : global;
        const ordinal = fragmented && index >= 0x10000 ? index - 0x10000 : index;
        if (!source || ordinal < 1 || ordinal > source.values.length) throw new Error('Invalid audio roll reference');
        return source.values[ordinal - 1];
    };
    const defaults = local?.version === 2 ? local : global;
    const fallback = defaults?.defaultIndex ? defaults.values[defaults.defaultIndex - 1] : null;
    let sample = first;
    if (mapping) {
        if (mapping[8] > 1 || (u32(mapping, 8) & 0xffffff)) throw new Error('Unsupported audio roll mapping');
        let at = 16;
        if (mapping[8] === 1) {
            if (u32(mapping, at) !== 0) throw new Error('Unsupported audio roll parameter');
            at += 4;
        }
        const rows = u32(mapping, at); at += 4;
        if (rows > MAX_ENTRIES || at + rows * 8 !== mapping.length) throw new Error('Invalid audio roll mapping');
        for (let i = 0; i < rows; i++, at += 8) {
            const amount = u32(mapping, at), index = u32(mapping, at + 4);
            if (amount > first + count - sample) throw new Error('Audio roll mapping exceeds samples');
            const value = amount ? resolve(index) : null;
            for (let n = 0; n < amount; n++) track.samples[sample++].roll = value;
        }
    }

    while (sample < first + count) track.samples[sample++].roll = fallback;
}
export function writeRollGroups(track) {
    if (!track.hasRollGroups) return [];
    const values = [...track.rollValues], ids = new Map(values.map((v, i) => [v, i + 1]));
    const runs = [];
    for (const sample of track.samples) {
        const index = sample.roll == null ? 0 : ids.get(sample.roll);
        if (index === undefined) throw new Error('Missing audio roll description');
        if (runs.length && runs.at(-1)[1] === index) runs.at(-1)[0]++;
        else runs.push([1, index]);
    }
    const payload = new Uint8Array(values.length * 2), view = new DataView(payload.buffer);
    values.forEach((v, i) => view.setInt16(i * 2, v));
    const type = new Uint8Array([114, 111, 108, 108]);
    return [full('sgpd', 1, type, words(2, values.length), payload),
        full('sbgp', 0, type, words(runs.length), wordArray(runs.flat()))];
}

const MAX_SAMPLES = 250000;
const optional = (bytes, type) => children(bytes).find(item => item.type === type)?.bytes;
function table(bytes, width) {
    const count = u32(bytes, 12);
    if (count > MAX_SAMPLES || 16 + count * width > bytes.length) throw new Error('Invalid sample table');
    return Array.from({ length: count }, (_, index) => 16 + index * width);
}
function expand(bytes, signed = false) {
    const out = [];
    for (const at of table(bytes, 8)) {
        const count = u32(bytes, at), value = signed ? i32(bytes, at + 4) : u32(bytes, at + 4);
        if (out.length + count > MAX_SAMPLES) throw new Error('Too many samples');
        for (let index = 0; index < count; index++) out.push(value);
    }
    return out;
}
function progressive(track) {
    const stbl = track.stbl, sizes = child(stbl, 'stsz');
    const fixed = u32(sizes, 12), count = u32(sizes, 16);
    if (count > MAX_SAMPLES || (!fixed && 20 + count * 4 > sizes.length)) throw new Error('Invalid sample sizes');
    const durations = expand(child(stbl, 'stts'));
    const ctts = optional(stbl, 'ctts'), cts = ctts ? expand(ctts, ctts[8] === 1) : null;
    if (ctts && ctts[8] > 1) throw new Error('Unsupported composition offsets');
    if (durations.length !== count || (cts && cts.length !== count)) throw new Error('Incomplete sample timing');
    const offsets = optional(stbl, 'co64') || child(stbl, 'stco');
    const wide = text(offsets, 4) === 'co64', chunks = table(offsets, wide ? 8 : 4);
    const map = child(stbl, 'stsc'), entries = table(map, 12);
    const syncBox = optional(stbl, 'stss');
    const sync = syncBox ? new Set(table(syncBox, 4).map(at => u32(syncBox, at))) : null;
    let sample = 0, entry = 0, dts = 0;
    for (let index = 0; index < chunks.length; index++) {
        while (entry + 1 < entries.length && u32(map, entries[entry + 1]) <= index + 1) entry++;
        if (!entries.length || u32(map, entries[entry]) > index + 1) throw new Error('Invalid chunk map');
        const perChunk = u32(map, entries[entry] + 4), description = u32(map, entries[entry] + 8);
        let at = wide ? u64(offsets, chunks[index]) : u32(offsets, chunks[index]);
        if (!perChunk || sample + perChunk > count) throw new Error('Invalid chunk sample count');
        for (let j = 0; j < perChunk; j++, sample++) {
            const size = fixed || u32(sizes, 20 + sample * 4);
            track.samples.push({ at, size, duration: durations[sample], cts: cts?.[sample] || 0,
                dts, description, sync: !sync || sync.has(sample + 1) });
            at += size; dts += durations[sample];
        }
    }
    if (sample !== count) throw new Error('Missing media samples');
    applyRollGroups(track, stbl);
}
function fragment(track, bytes, start, defaults) {
    const first = track.samples.length;
    const tfhd = child(bytes, 'tfhd'), flags = u32(tfhd, 8) & 0xffffff;
    let at = 16, base = start, description = defaults?.description || 1;
    let duration = defaults?.duration || 0, size = defaults?.size || 0, sampleFlags = defaults?.flags || 0;
    if (flags & 1) { base = u64(tfhd, at); at += 8; }

    if (!(flags & 1) && !(flags & 0x20000) && track.multiTraf) throw new Error('Unsupported fragment base');
    if (flags & 2) { description = u32(tfhd, at); at += 4; }
    if (flags & 8) { duration = u32(tfhd, at); at += 4; }
    if (flags & 16) { size = u32(tfhd, at); at += 4; }
    if (flags & 32) sampleFlags = u32(tfhd, at);
    const tfdt = optional(bytes, 'tfdt');
    let dts = tfdt ? (tfdt[8] ? u64(tfdt, 12) : u32(tfdt, 12)) : track.nextDts || 0;
    if (track.samples.length && dts !== track.nextDts) throw new Error('Discontinuous media timing');
    if (!track.samples.length) track.startDts = dts;
    let position;
    for (const run of children(bytes).filter(item => item.type === 'trun')) {
        const trun = run.bytes, f = u32(trun, 8) & 0xffffff, count = u32(trun, 12);
        if (track.samples.length + count > MAX_SAMPLES) throw new Error('Too many samples');
        let p = 16, firstFlags;
        if (f & 1) { position = base + i32(trun, p); p += 4; }
        if (f & 4) { firstFlags = u32(trun, p); p += 4; }
        if (position === undefined) throw new Error('Missing fragment data offset');
        for (let index = 0; index < count; index++) {
            const dur = f & 0x100 ? u32(trun, p) : duration; if (f & 0x100) p += 4;
            const len = f & 0x200 ? u32(trun, p) : size; if (f & 0x200) p += 4;
            const fl = f & 0x400 ? u32(trun, p) : index === 0 && firstFlags !== undefined ? firstFlags : sampleFlags;
            if (f & 0x400) p += 4;
            const cts = f & 0x800 ? (trun[8] ? i32(trun, p) : u32(trun, p)) : 0; if (f & 0x800) p += 4;
            if (!dur || !len) throw new Error('Missing fragment sample properties');
            track.samples.push({ at: position, size: len, duration: dur, cts, dts, description, sync: !(fl & 0x10000) });
            position += len; dts += dur;
        }
        if (p > trun.length) throw new Error('Incomplete fragment sample table');
    }
    track.nextDts = dts;
    applyRollGroups(track, bytes, first, true);
}
export function inspectFile(file) {
    const top = topBoxes(file), moovBox = top.find(item => item.type === 'moov');
    if (!moovBox) throw new Error('Missing media initialization');
    const moov = file.read(moovBox.at, moovBox.length), mvhd = child(moov, 'mvhd');
    const timescale = u32(mvhd, mvhd[8] ? 28 : 20);
    if (!timescale) throw new Error('Invalid movie clock');
    const tracks = children(moov).filter(item => item.type === 'trak').map(item => {
        const trak = item.bytes, tkhd = child(trak, 'tkhd'), mdia = child(trak, 'mdia');
        const mdhd = child(mdia, 'mdhd'), stbl = child(child(mdia, 'minf'), 'stbl');
        const clock = u32(mdhd, mdhd[8] ? 28 : 20);
        if (!clock) throw new Error('Invalid track clock');
        return { file, trak, stbl, timescale: clock, movieTimescale: timescale,
            id: u32(tkhd, tkhd[8] ? 28 : 20), handler: text(child(mdia, 'hdlr'), 16),
            samples: [], startDts: 0, movieMoov: moov,
            composition: readComposition(stbl), rollDescriptions: readRollDescriptions(stbl) };
    });
    if (tracks.length > 16) throw new Error('Too many media tracks');
    const fragments = top.filter(item => item.type === 'moof');
    if (fragments.length) {
        for (const track of tracks) applyRollGroups(track, track.stbl);
        const mvex = child(moov, 'mvex'), defaults = new Map();
        for (const item of children(mvex).filter(item => item.type === 'trex')) {
            const b = item.bytes;
            defaults.set(u32(b, 12), { description: u32(b, 16), duration: u32(b, 20), size: u32(b, 24), flags: u32(b, 28) });
        }
        for (const item of fragments) {
            const trafs = children(file.read(item.at, item.length)).filter(b => b.type === 'traf');
            for (const traf of trafs) {
                const id = u32(child(traf.bytes, 'tfhd'), 12), track = tracks.find(t => t.id === id);
                if (!track) throw new Error('Unknown fragment track');
                track.multiTraf = trafs.length > 1;
                fragment(track, traf.bytes, item.at, defaults.get(id));
            }
        }
    } else tracks.forEach(progressive);
    const media = top.filter(item => item.type === 'mdat');
    const contains = sample => {
        let low = 0, high = media.length - 1;
        while (low <= high) {
            const mid = Math.floor((low + high) / 2), m = media[mid];
            if (sample.at < m.at) high = mid - 1;
            else if (sample.at >= m.at + m.length) low = mid + 1;
            else return sample.at >= m.at + m.header && sample.at + sample.size <= m.at + m.length;
        }
        return false;
    };
    for (const track of tracks) {
        const descriptions = children(child(track.stbl, 'stsd'), 16);
        for (const sample of track.samples) {

            sample.cts += track.composition?.shift || 0;
            if (!Number.isSafeInteger(sample.cts)) throw new Error('Inexact composition offset');
            if (!sample.size || sample.description < 1 || sample.description > descriptions.length ||
                !contains(sample)) {
                throw new Error('Invalid media sample location');
            }
        }
        track.duration = track.samples.reduce((sum, sample) => sum + sample.duration, 0);
        track.entries = descriptions;
    }
    return { moov, timescale, tracks };
}

function rle(type, samples, field, offset = 0) {
    const runs = [];
    const signed = type === 'ctts' && samples.some(s => s[field] + offset < 0);
    for (const sample of samples) {
        const value = sample[field] + offset;
        if (!Number.isSafeInteger(value) || value < (signed ? -0x80000000 : 0) ||
            value > (signed ? 0x7fffffff : 0xffffffff)) throw new Error('Sample timing exceeds field range');
        if (runs.length && runs.at(-1)[1] === value) runs.at(-1)[0]++;
        else runs.push([1, value]);
    }
    return full(type, signed ? 1 : 0,
        words(runs.length), wordArray(runs.flat()));
}
function durationBox(bytes, ticks) {
    if (!Number.isSafeInteger(ticks) || ticks < 0) throw new Error('Media duration too large');
    const type = text(bytes, 4);
    let copy = bytes.slice();

    if (!bytes[8] && ticks > 0xffffffff) {
        copy = new Uint8Array(bytes.length + 12);
        copy.set(bytes.subarray(0, 12)); put32(copy, 0, copy.length); copy[8] = 1;
        put64(copy, 12, u32(bytes, 12)); put64(copy, 20, u32(bytes, 16));
        const track = type === 'tkhd';
        copy.set(bytes.subarray(20, track ? 28 : 24), 28);
        copy.set(bytes.subarray(track ? 32 : 28), track ? 44 : 40);
    }
    const offset = type === 'tkhd' ? (copy[8] ? 36 : 28) : (copy[8] ? 32 : 24);
    if (copy[8]) put64(copy, offset, ticks); else put32(copy, offset, ticks);
    return copy;
}
function editTicks(value, from, to, roundUp = false) {
    if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(from) || from <= 0 ||
        !Number.isSafeInteger(to) || to <= 0) throw new Error('Inexact presentation timing');
    const numerator = BigInt(value) * BigInt(to), denominator = BigInt(from);
    if (!roundUp && numerator % denominator) throw new Error('Inexact presentation timing');
    const converted = Number((numerator + (roundUp ? denominator - 1n : 0n)) / denominator);
    if (!Number.isSafeInteger(converted)) throw new Error('Inexact presentation timing');
    return converted;
}
function editList(entries, source) {
    for (const entry of entries) {
        if (!Number.isSafeInteger(entry.duration) || entry.duration < 0 ||
            entry.time < -1n || entry.time > 0x7fffffffffffffffn) throw new Error('Inexact presentation timing');
    }

    const wide = source?.[8] === 1 || entries.some(e => e.duration > 0xffffffff || e.time > 0x7fffffffn);
    const stride = wide ? 20 : 12, payload = new Uint8Array(entries.length * stride);
    const view = new DataView(payload.buffer);
    entries.forEach((entry, index) => {
        const at = index * stride;
        if (wide) { put64(payload, at, entry.duration); view.setBigInt64(at + 8, entry.time); }
        else { put32(payload, at, entry.duration); view.setInt32(at + 4, Number(entry.time)); }
        put32(payload, at + (wide ? 16 : 8), entry.rate);
    });
    const result = full('elst', wide ? 1 : 0, words(entries.length), payload);
    if (source) result.set(source.subarray(9, 12), 9);
    return result;
}
function adjustedEdits(track, movieScale) {
    const edts = optional(track.trak, 'edts');
    if (!edts) {
        const fraction = track.presentationDelayFraction;
        const numerator = fraction ? fraction.numerator * BigInt(movieScale) : 0n;
        if (fraction && numerator % fraction.denominator) throw new Error('Inexact initial media timing');
        const delay = fraction ? Number(numerator / fraction.denominator) : 0;
        if (delay) {
            if (!Number.isSafeInteger(delay) || delay < 0) throw new Error('Inexact initial media timing');
            return box('edts', editList([
                { duration: delay, time: -1n, rate: 65536 },
                { duration: editTicks(track.duration, track.timescale, movieScale, true), time: 0n, rate: 65536 }
            ]));
        }
        return null;
    }
    const elst = child(edts, 'elst');
    if (elst[8] !== 0 && elst[8] !== 1) throw new Error('Unsupported presentation timing');
    if (!track.startDts && movieScale === track.movieTimescale) return edts;
    const width = elst[8] ? 20 : 12, view = new DataView(elst.buffer, elst.byteOffset, elst.byteLength);
    const entries = table(elst, width).map(at => {
        const duration = elst[8] ? u64(elst, at) : u32(elst, at);
        const p = at + (elst[8] ? 8 : 4);
        const raw = elst[8] ? view.getBigInt64(p) : BigInt(i32(elst, p));
        const time = raw === -1n ? -1n : raw - BigInt(track.startDts);
        if (raw !== -1n && time < 0n) throw new Error('Unsupported initial media timestamp');
        return { duration: editTicks(duration, track.movieTimescale, movieScale), time,
            rate: u32(elst, at + (elst[8] ? 16 : 8)) };
    });
    return replace(edts, { elst: editList(entries, elst) });
}
function presentationDuration(track, movieScale, edits) {
    if (edits) {
        const elst = child(edits, 'elst'), width = elst[8] ? 20 : 12;
        const durations = table(elst, width).map(at => elst[8] ? u64(elst, at) : u32(elst, at));
        if (durations.length && durations.every(duration => duration > 0)) return durations.reduce((n, d) => n + d, 0);
    }
    return Math.ceil(track.duration * movieScale / track.timescale);
}
function rebuildTrack(track, id, movieScale) {
    const samples = track.samples, chunks = track.chunks;
    const stsc = [];
    for (let index = 0; index < chunks.length; index++) {
        const c = chunks[index];
        if (!index || c.count !== chunks[index - 1].count || c.description !== chunks[index - 1].description) {
            stsc.push(words(index + 1, c.count, c.description));
        }
    }
    const co64 = new Uint8Array(4 + chunks.length * 8);
    put32(co64, 0, chunks.length);
    chunks.forEach((chunk, index) => put64(co64, 4 + index * 8, chunk.offset || 0));
    const sync = samples.flatMap((sample, index) => sample.sync ? [index + 1] : []);
    const tables = { stsd: child(track.stbl, 'stsd'), stts: rle('stts', samples, 'duration'),
        stsc: full('stsc', 0, words(stsc.length), new Uint8Array(stsc.reduce((n, b) => n + b.length, 0))), co64: full('co64', 0, co64),
        stsz: full('stsz', 0, words(0, samples.length), wordArray(samples.map(s => s.size))) };
    let mapOffset = 16;
    for (const entry of stsc) { tables.stsc.set(entry, mapOffset); mapOffset += entry.length; }
    if (samples.some(s => s.cts) || track.composition?.shift) tables.ctts = rle('ctts', samples, 'cts', -(track.composition?.shift || 0));
    const composition = writeComposition(track);
    if (composition) tables.cslg = composition;
    if (sync.length !== samples.length) tables.stss = full('stss', 0, words(sync.length), wordArray(sync));

    const stbl = box('stbl', ...Object.values(tables), ...writeRollGroups(track));
    const mdia = child(track.trak, 'mdia'), minf = child(mdia, 'minf');
    const sourceTkhd = child(track.trak, 'tkhd');
    const edits = adjustedEdits(track, movieScale);
    const tkhd = durationBox(sourceTkhd, presentationDuration(track, movieScale, edits));
    put32(tkhd, tkhd[8] ? 28 : 20, id);
    const rebuilt = replace(mdia, { minf: replace(minf, { stbl }), mdhd: durationBox(child(mdia, 'mdhd'), track.duration) });
    const trak = replace(track.trak, { tkhd, mdia: rebuilt, ...(edits ? { edts: edits } : {}) }, ['tref']);
    return trak;
}

export function planMux(video, audio, extra = []) {
    const tracks = [video, audio, ...extra];
    if (video.handler !== 'vide' || audio.handler !== 'soun' || tracks.some(t => !t.samples.length)) throw new Error('Missing audio or video');

    const originTrack = video.startDts / video.timescale <= audio.startDts / audio.timescale ? video : audio;
    const origin = originTrack.startDts / originTrack.timescale;
    for (const track of tracks) {
        track.presentationDelay = track === video || track === audio || track.handler === 'clcp'
            ? Math.max(0, track.startDts / track.timescale - origin) : 0;
        track.presentationDelayFraction = track.presentationDelay ? {
            numerator: BigInt(track.startDts) * BigInt(originTrack.timescale) - BigInt(originTrack.startDts) * BigInt(track.timescale),
            denominator: BigInt(track.timescale) * BigInt(originTrack.timescale)
        } : null;
        if (track.entries.some(e => ['encv', 'enca'].includes(e.type))) throw new Error('Media remains encrypted');
        track.chunks = [];
        let index = 0;
        while (index < track.samples.length) {
            const first = index, sample = track.samples[index], end = sample.dts + track.timescale / 2;
            while (index < track.samples.length && track.samples[index].description === sample.description && track.samples[index].dts < end) index++;
            track.chunks.push({ track, first, count: index - first, description: sample.description,
                time: (sample.dts - track.startDts) / track.timescale + track.presentationDelay });
        }
    }
    const order = tracks.flatMap(track => track.chunks).sort((a, b) => a.time - b.time);
    const payloadBytes = tracks.reduce((sum, t) => sum + t.samples.reduce((n, s) => n + s.size, 0), 0);
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    const scale = tracks.reduce((clock, track) => {
        for (const value of [track.movieTimescale, track.timescale]) clock = clock / gcd(clock, value) * value;
        return clock;
    }, 1);
    if (!Number.isSafeInteger(scale) || scale > 0xffffffff) throw new Error('Incompatible movie clocks');
    const sourceMoov = box('moov', durationBox(child(video.movieMoov, 'mvhd'),
        Math.max(...tracks.map(t => presentationDuration(t, scale, adjustedEdits(t, scale))))));
    const header = child(sourceMoov, 'mvhd'); put32(header, header[8] ? 28 : 20, scale);
    put32(sourceMoov, sourceMoov.length - 4, tracks.length + 1);
    const renderMoov = () => box('moov', child(sourceMoov, 'mvhd'), ...tracks.map((track, index) => rebuildTrack(track, index + 1, scale)));
    const ftyp = box('ftyp', new Uint8Array([105,115,111,109]), words(512), new Uint8Array([105,115,111,109,105,115,111,50,109,112,52,49]));
    return { tracks, order, payloadBytes, renderMoov, ftyp };
}

export function writeMux(plan, output, decorate = moov => moov, progress = () => {}) {
    let moov = decorate(plan.renderMoov());
    let position = plan.ftyp.length + moov.length + 16;
    for (const chunk of plan.order) {
        chunk.offset = position;
        for (let index = chunk.first; index < chunk.first + chunk.count; index++) position += chunk.track.samples[index].size;
    }
    const finalMoov = decorate(plan.renderMoov());
    if (finalMoov.length !== moov.length) throw new Error('Unstable movie header');
    moov = null;
    output.handle.truncate(0);
    output.write(plan.ftyp); output.write(finalMoov);
    const mdat = new Uint8Array(16); put32(mdat, 0, 1); mdat.set([109,100,97,116], 4); put64(mdat, 8, plan.payloadBytes + 16);
    output.write(mdat);
    let done = 0;
    for (const chunk of plan.order) {
        const samples = chunk.track.samples.slice(chunk.first, chunk.first + chunk.count);
        let at = samples[0].at, length = 0;
        for (const sample of samples) {
            if (sample.at !== at + length) { chunk.track.file.copyTo(output, at, length); at = sample.at; length = 0; }
            length += sample.size;
        }
        chunk.track.file.copyTo(output, at, length);
        done += samples.reduce((sum, sample) => sum + sample.size, 0); progress(done / plan.payloadBytes);
    }
    if (output.size !== position) throw new Error('Incomplete movie output');
    output.handle.flush();
}

export function verifyMux(output, originals) {
    const final = inspectFile(output);
    if (final.tracks.length !== originals.length) throw new Error('Media verification failed');
    for (const original of originals) {
        const current = final.tracks.find(track => track.handler === original.handler);
        const expectedHeader = child(original.trak, 'tkhd'), actualHeader = current && child(current.trak, 'tkhd');
        const expectedComposition = writeComposition(original), actualComposition = current && optional(current.stbl, 'cslg');
        if (!current || current.timescale !== original.timescale || current.samples.length !== original.samples.length ||
            current.duration !== original.duration || !!current.hasRollGroups !== !!original.hasRollGroups ||
            u16(actualHeader, actualHeader[8] ? 54 : 42) !== u16(expectedHeader, expectedHeader[8] ? 54 : 42) ||
            (current.composition?.shift ?? null) !== (original.composition?.shift ?? null) ||
            (expectedComposition && (!actualComposition || expectedComposition.length !== actualComposition.length || expectedComposition.some((b, i) => b !== actualComposition[i]))) ||
            current.samples.some((s, i) => s.size !== original.samples[i].size || s.duration !== original.samples[i].duration ||
                s.cts !== original.samples[i].cts || s.dts !== original.samples[i].dts - original.startDts ||
                (s.roll ?? null) !== (original.samples[i].roll ?? null) || s.description !== original.samples[i].description || s.sync !== original.samples[i].sync) ||
            current.entries.length !== original.entries.length || original.entries.some((entry, index) =>
                entry.bytes.length !== current.entries[index].bytes.length || entry.bytes.some((b, i) => b !== current.entries[index].bytes[i]))) {
            throw new Error('Media verification failed');
        }
    }
    return final;
}

export function subtitleTrack(cues, movieTimescale, video, audio) {
    const header = child(video.trak, 'tkhd');

    const width = u32(header, header.length - 8) / 65536 || u16(video.entries[0].bytes, 32);
    const height = u32(header, header.length - 4) / 65536 || u16(video.entries[0].bytes, 34);
    if (!(width > 0 && width <= 32767 && height > 0 && height <= 32767)) throw new Error('Unsupported subtitle geometry');
    const subtitleHeight = Math.max(1, Math.round(height * .15));
    const usedGroups = new Set([video, audio].filter(Boolean).map(track => {
        const h = child(track.trak, 'tkhd');
        return u16(h, h[8] ? 54 : 42);
    }));
    let group = 2;
    while (usedGroups.has(group)) group++;
    const encoder = new TextEncoder(), samples = [], payloads = [];
    let dts = 0, at = 0;
    const add = (text, duration) => {
        if (duration <= 0) return;
        if (!Number.isSafeInteger(duration) || duration > 0xffffffff || !Number.isSafeInteger(dts + duration)) throw new Error('Invalid subtitle timing');
        const encoded = encoder.encode(text);
        if (encoded.length > 65535) throw new Error('Subtitle too long');
        const bytes = new Uint8Array(encoded.length + 2);
        bytes[0] = encoded.length >> 8; bytes[1] = encoded.length & 255; bytes.set(encoded, 2);
        samples.push({ at, size: bytes.length, duration, cts: 0, dts, description: 1, sync: true });
        payloads.push(bytes); at += bytes.length; dts += duration;
    };
    for (const cue of cues) {
        if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end)) throw new Error('Invalid subtitle timing');
        const start = Math.max(dts, Math.round(cue.start)), end = Math.round(cue.end);
        add('', start - dts); add(cue.text, end - dts);
    }
    add('', 1);
    const payload = concat(...payloads);
    const file = { size: payload.length, read: (at, length) => payload.slice(at, at + length), copyTo: (output, at, length) => { if (length) output.write(payload.subarray(at, at + length)); } };
    const tkhd = new Uint8Array(84); tkhd[3] = 3; put32(tkhd, 12, 3);

    tkhd[34] = group >> 8; tkhd[35] = group & 255;
    put32(tkhd, 40, 65536); put32(tkhd, 56, 65536); put32(tkhd, 72, 1073741824);
    put32(tkhd, 68, Math.round((height - subtitleHeight) * 65536));
    put32(tkhd, 76, Math.round(width * 65536)); put32(tkhd, 80, subtitleHeight * 65536);
    const mdhd = new Uint8Array(24); put32(mdhd, 12, 1000); mdhd[20] = 0x15; mdhd[21] = 0xc7;
    const hdlr = concat(words(0, 0), new Uint8Array([115,98,116,108]), new Uint8Array(12), encoder.encode('Closed captions\0'));
    const tx3g = new Uint8Array(38); tx3g[7] = 1; tx3g[12] = 0; tx3g[13] = 0xff;
    const rectangle = new DataView(tx3g.buffer);
    rectangle.setInt16(22, subtitleHeight); rectangle.setInt16(24, Math.round(width));

    tx3g[31] = 1; tx3g[33] = 16; tx3g.fill(255, 34, 38);
    const font = box('ftab', new Uint8Array([0,1,0,1,5,65,114,105,97,108]));
    const stsd = full('stsd', 0, words(1), box('tx3g', tx3g, font));
    const stbl = box('stbl', stsd);
    const dinf = box('dinf', full('dref', 0, words(1), box('url ', words(1))));
    const trak = box('trak', box('tkhd', tkhd), box('mdia', box('mdhd', mdhd), box('hdlr', hdlr), box('minf', full('nmhd', 0), dinf, stbl)));
    return { file, trak, stbl, handler: 'sbtl', timescale: 1000, movieTimescale, samples, duration: dts,
        startDts: 0, entries: children(stsd, 16) };
}
