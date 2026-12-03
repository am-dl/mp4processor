import { readFileSync } from 'node:fs';
import { Atoms } from './index.js';

const buf = new Uint8Array(readFileSync('test_tagged.m4a'));
const atoms = new Atoms(buf);

function printAtom(atom, indent = 0) {
    const pad = '  '.repeat(indent);
    console.log(`${pad}[${atom.name}] offset=${atom.offset} length=${atom.length} dataoffset=${atom._dataoffset}`);
    if (atom.children) {
        for (const child of atom.children) {
            printAtom(child, indent + 1);
        }
    }
}

for (const a of atoms.atoms) {
    printAtom(a);
}
